// Every server console call goes through safeErrorFields, including
// Next's own: installed by register() in src/instrumentation.ts.
//
// Next prints an uncaught server error (a page, layout, generateMetadata,
// or server action that throws) with console.error(error), or through its
// logger as console.error("⨯", error) (next/dist/server/route-modules/
// route-module.js onRequestError, next/dist/server/base-server.js logError,
// next/dist/build/output/log.js). Node then prints the error in full: a
// DrizzleQueryError's message is "Failed query: <sql>\nparams: <params>",
// and its Neon cause carries detail, hint, and where, so a failed query
// could log session hashes, Clerk ids, names, and emails.
//
// The wrapper replaces, before the real console method sees them:
// - any Error (also from another realm), DOMException, or error-like
//   object (a string stack, or a name and a message) with
//   safeErrorFields(error), plus its digest when it is a short plain
//   token, so the id the browser shows still matches the log line;
// - the same, nested in plain objects and arrays, MAX_DEPTH deep (cycle
//   safe); a plain object or array deeper than that becomes
//   { redacted: "TooDeep" };
// - any other object (a Map, a Set, a Date, a URL, a class instance, a
//   Proxy, a plain object with its own [util.inspect.custom]) with its
//   class name only, { redacted: "Map", size: 2 } or { redacted: "Box" }:
//   its contents are never printed, and its inspect.custom never called;
// - everything else util.inspect would print of a plain object or array,
//   walked by Reflect.ownKeys: an array's own non-index properties (a
//   RegExp match's input and groups) are dropped, as are an object's
//   non-enumerable ones; keys are redacted as text; a symbol whose
//   description isn't a plain name, as a key or a value, becomes
//   Symbol([redacted]); a function with own properties past the usual
//   ones, or a name that isn't a plain name, becomes
//   { redacted: "Function" };
// - text, by redactLogText: an error dump, a database message that can
//   echo a row, or an error line ("TypeError: ...", also labeled:
//   "createReading: TypeError: ...", "Uncaught TypeError: ...") whose
//   message isn't one of FIXED_ERROR_MESSAGES becomes REDACTED_TEXT, and
//   a URL, an email, an IP, or a token-shaped value inside other text
//   becomes REDACTED_PART;
// - when the format string (the first argument, or assert's second) has
//   a "%" and becomes REDACTED_TEXT, every other string argument too:
//   they were its values ("createReading: TypeError: %s"), and Node
//   prints them after it once its specifiers are gone; so does any other
//   argument a specifier of it takes (an object under %o, %O or %j, a
//   number under %d);
// - text longer than MAX_LOG_TEXT_LENGTH: cut before any rule reads it
//   (and any word the cut lands in dropped), then cleaned, then marked
//   with TRUNCATED_MARKER; and a whole line Node would print longer than
//   that, cut the same way.
// Other arguments (numbers, booleans, plain functions) are passed through.
//
// It never throws: a getter or proxy trap that throws, or a toString that
// throws when Node formats the line, gives a fixed { redacted:
// "Unloggable" } (or a fixed line) instead of breaking the log call.
// Next logs from inside its own error handling.
//
// The text rules are best effort, and lean towards redacting. The real
// guard for a caught error is the lint rule (unpack/no-raw-error-log),
// which keeps raw errors, and text taken from them, away from log calls.

import { format, inspect, types } from "node:util";
import { AWS_KEY_ID_PREFIX, FIXED_ERROR_MESSAGES, safeErrorFields } from "./safe-error-fields";

export const CONSOLE_METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir", "assert"] as const;

export const REDACTED_TEXT = "[redacted: error text]";
export const REDACTED_PART = "[redacted]";
// The line printed when the console itself throws while formatting.
export const UNLOGGABLE_LINE = "[redacted: unloggable log line]";

// The longest text the rules below ever read, and the longest line the
// wrapper prints. Longer text is cut first (see capLogText): the rules
// read a long run with no spaces in quadratic time (100,000 characters
// took about 40 seconds, holding up the whole server), and no useful log
// line is that long.
export const MAX_LOG_TEXT_LENGTH = 10_000;
// Ends cut text. No rule below matches it, so it prints as it is.
export const TRUNCATED_MARKER = "…[truncated]";

// What stands in for a value that isn't printed: a class name (and a
// size for a Map or Set), "TooDeep", or "Unloggable".
export type RedactedValue = { redacted: string; size?: number };

const INSTALLED = Symbol.for("unpack.safeConsole.installed");

// How deep the wrapper walks plain objects and arrays. The argument is
// depth 0. A plain object or array at depth MAX_DEPTH is replaced by
// { redacted: "TooDeep" } (an error there still becomes its safe fields),
// so nothing past the limit is ever printed as it is. Why 5: the app's
// own log arguments are at most 3 deep (fields, causes, a cause's level);
// Node prints a console line with util.inspect's default depth 2, and %o
// with depth 4, which shows objects down to depth 4 and prints those at
// depth 5 as [Object]. So the limit cuts only what no default format
// would show, and only console.dir(x, { depth: null }) loses anything.
export const MAX_DEPTH = 5;

// Next's digests: a number as a string, maybe with "@E123" (its error
// code). Never a redirect's or not-found's digest, which hold a path.
const DIGEST_PATTERN = /^[A-Za-z0-9_@-]{1,64}$/;
const CLASS_NAME_PATTERN = /^[A-Za-z_$][\w$]{0,79}$/;
// A symbol description printed as it is: a dotted name with no digits
// (Symbol.toStringTag, nodejs.util.inspect.custom). Anything else prints
// as Symbol([redacted]).
const SYMBOL_DESCRIPTION_PATTERN = /^[A-Za-z_$][A-Za-z_$.]{0,79}$/;
const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");
// The own keys every function has; util.inspect prints any other after
// [Function: name].
const FUNCTION_KEYS = new Set<PropertyKey>(["length", "name", "prototype", "arguments", "caller"]);
const INDEX_PATTERN = /^(0|[1-9]\d*)$/;

// The whole text is an error dump.
//
// Space at a line's start or end is matched as H below (whitespace but a
// line break), not \s: under the m flag, \s* from each line start would run
// on across every blank line after it, quadratic on text that is mostly
// line breaks. It finds the same lines: one that \s* reaches across a
// line break, H finds from the start of that last line.
const DUMP_PATTERNS = [
  /Failed query:/,
  // A Postgres or Neon error's fields, as util.inspect or Next prints
  // them.
  /^[^\S\r\n\u2028\u2029]*(params|detail|hint|query|internalQuery|internalPosition|constraint|routine|sourceError):/m,
  // Postgres's own where (a quoted value, or a PL/pgSQL or SQL context).
  // An app label such as "where: createReading" is kept.
  /^[^\S\r\n\u2028\u2029]*where:\s*(['"`]|.*\b(line \d+|PL\/pgSQL|SQL (statement|function))\b)/m,
  // psql's and the server log's field lines.
  /^[^\S\r\n\u2028\u2029]*(DETAIL|HINT|CONTEXT|STATEMENT|QUERY):/m,
  /\[cause\]/,
  // A stack frame.
  /^[^\S\r\n\u2028\u2029]*at .+:\d+:\d+\)?[^\S\r\n\u2028\u2029]*$/m,
];

// A database message that can echo a row's values or the input (Postgres
// quotes them, in the message or its detail).
const DATABASE_MESSAGE_PATTERNS = [
  /\bKey \(.*\)=\(/,
  /\bFailing row contains\b/i,
  /\binvalid input (syntax|value) for\b/i,
  /\bduplicate key value\b/i,
  /\bviolates (unique|foreign key|check|not-null|exclusion) constraint\b/i,
  /\bnew row for relation\b/i,
  /\bnull value in column\b/i,
  /\bvalue too long for type\b/i,
  /\bout of range\b/i,
  /\bmalformed (array|record|range) literal\b/i,
  /\bsyntax error at or near\b/i,
  /\bunterminated quoted (string|identifier)\b/i,
  /\bpassword authentication failed\b/i,
  /\b(relation|column|function|type|role|database|schema|constraint|operator|index|sequence) "[^"]*" (does not exist|already exists)\b/i,
];

// An error line: "SomeError: message" (or "Error [CODE]: message", and
// any whitespace after the colon: a tab, a newline, a no-break space),
// what String(error) and a stack's first line look like, anywhere in a
// line, so a labeled one counts too ("createReading: TypeError: ...",
// "Uncaught TypeError: ...", "[createReading] RangeError: ...",
// "createReading failed: TypeError: ..."). ERROR_MARK finds the error
// class and its colon; text holding one is kept only when the whole text
// (but for whitespace at its end) is one KEPT_ERROR_LINE: an optional
// "Uncaught ", an optional label that is a plain code name, the class, ": "
// and a message that is exactly one of FIXED_ERROR_MESSAGES
// (safe-error-fields.ts). Anything else redacts the whole text, however
// plain it looks: a name, a title, or a reading's sentence is letters and
// commas too, and so is a label with a space in it, or text after an
// allowed message, on its line or on the next.
//
// ERROR_MARK starts only where a run of letters starts, so it reads each
// run once (no quadratic backtracking on a long word).
const ERROR_MARK = /(?<![A-Za-z])[A-Za-z]*(?:Error|Exception)(?:\s\[[\w-]+\])?:\s/;
// A label kept in front of an allowed message: a code name such as
// createReading or questions.generate. A lowercase start, letters, "_"
// and "." only, so not a capitalized name ("Maya"), and never digits (a
// Clerk id, a token). Bounded, and it must end in ": ", so it can't
// trade characters with the class after it. No m flag: "." stops at a
// line break and $ is the end of the text, so a second line never passes.
const KEPT_ERROR_LINE = /^\s*(?:Uncaught )?(?:[a-z][A-Za-z_.]{0,79}: )?[A-Za-z]*(?:Error|Exception)(?:\s\[[\w-]+\])?: (.*)$/;

// Characters an email's local part or domain can hold (as matched here).
const EMAIL_PART = /[^\s@'"`<>(),;:]/;
// An email from its "@": the domain, then the local part is found by
// redactEmails, walking back from the "@".
const EMAIL_AT = /@[^\s@'"`<>(),;:]+\.[A-Za-z]{2,}\b/g;

// Each email (one or more EMAIL_PART characters, "@", a domain ending in
// a dot and two or more letters) replaced by REDACTED_PART. The same
// matches as the regex /[^\s@'"`<>(),;:]+@[^\s@'"`<>(),;:]+\.[A-Za-z]{2,}\b/g,
// in linear time: that one, tried at each character of a long run with no
// "@" (a long word, "a.a.a..."), reads on to the run's end every time.
// The local part runs back from the "@" to the run's start, or to the end
// of the email before it, as the regex's leftmost match would.
function redactEmails(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(EMAIL_AT)) {
    let start = match.index;
    while (start > last && EMAIL_PART.test(text[start - 1])) start -= 1;
    if (start === match.index) continue;
    out += text.slice(last, start) + REDACTED_PART;
    last = match.index + match[0].length;
  }
  return last === 0 ? text : out + text.slice(last);
}

// A scheme's characters, a URL's rest after "://", and what \b reads as a
// word character (no u flag, so ASCII only).
const SCHEME_CHAR = /[a-z0-9+.-]/i;
const SCHEME_START = /[a-z]/i;
const WORD_CHAR = /\w/;
const URL_REST = /[^\s'"`<>]*/y;
// A scheme run this long is taken whole (with the word it is "_"-joined to).
const LONG_SCHEME = 65;

// Each URL or connection string replaced by REDACTED_PART. The same
// matches as /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>]*/gi, in linear time: that
// one, tried at each word start in a long run with no "://" ("a-a-a-..."),
// reads on to the run's end every time. Here each "://" is found first,
// and its scheme run (the SCHEME_CHAR characters right before it) read
// once: the URL starts where the regex's leftmost match would, the first
// letter in the run at a word start.
//
// One addition: a run of LONG_SCHEME or more starting at a word start or
// after a character that is not a word character (so a long run starting
// with a digit) is taken from where it starts. When it is joined by "_" to
// a word before it ("client_9991636202_<run>://x"), the URL starts at the
// start of that whole joined word instead (word characters, [A-Za-z0-9_],
// walked back from the run, never past the previous URL's end): taking
// only the run left the word too short for its own rule (a Clerk id, a
// key, a token) to catch, and taking neither left the URL whole. The
// joined secret and the URL become one REDACTED_PART.
//
// Still linear: each walk back covers characters between the previous
// "://" (whose ":" and "/" are neither scheme nor word characters) and
// this one, so no two walks share a character, and the word walk is
// followed by a match that moves `last` past this "://", so those
// characters are never read again.
function redactUrls(text: string): string {
  let out = "";
  let last = 0;
  let from = 0;
  for (let colon = text.indexOf("://", from); colon !== -1; colon = text.indexOf("://", from)) {
    // A previous URL ends at whitespace, a quote, or the text's end, none
    // a scheme character, so the walk back never reaches into it.
    let run = colon;
    while (run > last && SCHEME_CHAR.test(text[run - 1])) run -= 1;
    let start = -1;
    if (colon - run >= LONG_SCHEME) {
      start = run;
      if (text[run - 1] === "_") {
        while (start > last && WORD_CHAR.test(text[start - 1])) start -= 1;
      }
    } else {
      for (let i = run; i < colon; i += 1) {
        if (SCHEME_START.test(text[i]) && (i === 0 || !WORD_CHAR.test(text[i - 1]))) {
          start = i;
          break;
        }
      }
    }
    if (start === -1) {
      from = colon + 1;
      continue;
    }
    URL_REST.lastIndex = colon + 3;
    URL_REST.exec(text);
    out += text.slice(last, start) + REDACTED_PART;
    last = URL_REST.lastIndex;
    from = last;
  }
  return last === 0 ? text : out + text.slice(last);
}

// Parts of other text that are data: replaced, the rest kept. A rule here
// must read text of MAX_LOG_TEXT_LENGTH in well under a few milliseconds:
// none may read on to the end of a long run from each of its characters.
const PART_PATTERNS: (RegExp | ((text: string) => string))[] = [
  // A URL or a connection string (see redactUrls), and a bare www. host.
  redactUrls,
  /\bwww\.[^\s'"`<>]+/gi,
  // An email.
  redactEmails,
  // An IPv4 address.
  /\b\d{1,3}(\.\d{1,3}){3}\b/g,
  // Credentials: a bearer token, a JWT, Stripe-like and webhook secrets,
  // and name=value or name: value for a secret's usual names.
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(\.[A-Za-z0-9_-]*)?/g,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]+/g,
  /\bwhsec_[A-Za-z0-9+/=]+/g,
  /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|cookie)\s*[=:]\s*[^\s,;&]+/gi,
  // A Clerk id (user_2abc..., sess_..., org_...): 20 or more characters
  // after the prefix, digits or not (a base62 id can have none), or a
  // shorter one with a digit.
  /\b(user|sess|org|client|sms|idn|inv)_([A-Za-z0-9]{20,}|(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{10,})\b/g,
  // A hash or token: a long run of letters and digits (a uuid's parts
  // are shorter), or a longer base64 run with mixed case and digits. The
  // base64 one starts only where its run starts: a run that fails there
  // fails at each later character too (its rest holds less), and trying
  // each one read the rest of the run again.
  /\b(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{24,}\b/g,
  /(?<![A-Za-z0-9+/_-])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*\d)[A-Za-z0-9+/_-]{40,}={0,2}/g,
  // An AWS access key id: AKIA or ASIA and exactly 16 uppercase letters or
  // digits, the 20 characters every one has. Last, so it changes nothing
  // the rules above already took (a key joined into a longer token). Not
  // next to another letter or digit (a 21-character run is no key id, and
  // isn't cut into a redacted part and a kept rest), but "_" may join it
  // ("aws_key_AKIA..."), unlike \b. Fixed length, so linear.
  new RegExp(`(?<![A-Za-z0-9])${AWS_KEY_ID_PREFIX}[A-Z0-9]{16}(?![A-Za-z0-9])`, "g"),
];

function hasUnlistedErrorLine(text: string): boolean {
  if (!ERROR_MARK.test(text)) return false;
  const message = KEPT_ERROR_LINE.exec(text.trimEnd())?.[1];
  return message === undefined || !FIXED_ERROR_MESSAGES.has(message);
}

const WHITESPACE = /\s/;

// The first MAX_LOG_TEXT_LENGTH characters of the text, less room for
// TRUNCATED_MARKER, or undefined when it is short enough already. When the
// cut lands inside a word (a run of non-whitespace), the whole word goes,
// so no piece of a key, an email, or a token is left for the rules to miss.
function cutLogText(text: string): string | undefined {
  if (text.length <= MAX_LOG_TEXT_LENGTH) return undefined;
  let end = MAX_LOG_TEXT_LENGTH - TRUNCATED_MARKER.length;
  if (!WHITESPACE.test(text[end])) {
    while (end > 0 && !WHITESPACE.test(text[end - 1])) end -= 1;
  }
  return text.slice(0, end);
}

// The text cut to MAX_LOG_TEXT_LENGTH, ending in TRUNCATED_MARKER, or the
// text itself when it fits. It only cuts: what it keeps is not cleaned.
export function capLogText(text: string): string {
  const cut = cutLogText(text);
  return cut === undefined ? text : cut + TRUNCATED_MARKER;
}

// True when the whole text is to go: an error dump, a database message,
// or an error line whose message isn't one of FIXED_ERROR_MESSAGES. Reads
// only the text's first MAX_LOG_TEXT_LENGTH characters (see cutLogText).
export function looksLikeErrorDump(text: string): boolean {
  text = cutLogText(text) ?? text;
  return (
    DUMP_PATTERNS.some((pattern) => pattern.test(text)) ||
    DATABASE_MESSAGE_PATTERNS.some((pattern) => pattern.test(text)) ||
    hasUnlistedErrorLine(text)
  );
}

// The text as the wrapper logs it: cut first (see cutLogText), then
// REDACTED_TEXT for a dump, else the text with each data-shaped part
// replaced by REDACTED_PART, and TRUNCATED_MARKER after it if it was cut.
export function redactLogText(text: string): string {
  const cut = cutLogText(text);
  const kept = cut ?? text;
  if (looksLikeErrorDump(kept)) return REDACTED_TEXT;
  const out = PART_PATTERNS.reduce(
    (part, rule) => (typeof rule === "function" ? rule(part) : part.replace(rule, REDACTED_PART)),
    kept,
  );
  return cut === undefined ? out : out + TRUNCATED_MARKER;
}

function isPlainContainer(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// A plain container util.inspect would print some other way: a Proxy
// (inspect prints its target, past any trap) or one with its own
// inspect.custom (never called here). Both become redactedObject.
function isOpaqueContainer(value: object): boolean {
  return types.isProxy(value) || Object.prototype.hasOwnProperty.call(value, INSPECT_CUSTOM);
}

// An own key util.inspect prints for this container, and the copy keeps:
// an array's indices, an object's enumerable keys.
function isCopiedKey(container: object, key: PropertyKey): boolean {
  if (Array.isArray(container)) return typeof key === "string" && INDEX_PATTERN.test(key) && Number(key) < container.length;
  return Reflect.getOwnPropertyDescriptor(container, key)?.enumerable === true;
}

function safeSymbol(symbol: symbol): symbol {
  const { description } = symbol;
  return description === undefined || SYMBOL_DESCRIPTION_PATTERN.test(description) ? symbol : Symbol(REDACTED_PART);
}

function safeKey(key: string | symbol): string | symbol {
  return typeof key === "symbol" ? safeSymbol(key) : redactLogText(key);
}

// A function util.inspect prints as [Function: name] (or [class name])
// and nothing more: no own properties past the usual ones, and a plain
// name. Not a Proxy, whose target inspect would print instead.
function isPlainFunction(fn: object): boolean {
  if (types.isProxy(fn)) return false;
  if (!Reflect.ownKeys(fn).every((key) => FUNCTION_KEYS.has(key))) return false;
  const name = Reflect.getOwnPropertyDescriptor(fn, "name")?.value;
  if (name === undefined || name === "") return true;
  // fn.bind(...) is named "bound fn".
  return typeof name === "string" && CLASS_NAME_PATTERN.test(name.replace(/^(bound )+/, ""));
}

// safeErrorFields' own output (or a log line built on it): already safe,
// even with a fixed app message.
function isSafeFields(value: Record<string, unknown>): boolean {
  return Array.isArray(value.causes) && typeof value.timedOut === "boolean";
}

export function isErrorLike(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  try {
    if (value instanceof Error) return true;
    if (typeof DOMException === "function" && value instanceof DOMException) return true;
    if (Object.prototype.toString.call(value) === "[object Error]") return true;
    const { name, message, stack } = value as Record<string, unknown>;
    if (typeof stack === "string") return true;
    return typeof name === "string" && typeof message === "string" && !isSafeFields(value as Record<string, unknown>);
  } catch {
    // A getter or proxy that throws: not known to be an error. The
    // wrapper then makes it { redacted: "Unloggable" } when it reads it.
    return false;
  }
}

function unloggable(): RedactedValue {
  return { redacted: "Unloggable" };
}

// A Map, a Set, a Date, a class instance: its class name, and a Map's or
// Set's size. Never its contents.
export function redactedObject(value: object): RedactedValue {
  if (value instanceof Map || value instanceof Set) {
    return { redacted: className(value, value instanceof Map ? "Map" : "Set"), size: value.size };
  }
  return { redacted: className(value, "Object") };
}

function className(value: object, fallback: string): string {
  const name = (Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null)?.constructor?.name;
  return typeof name === "string" && CLASS_NAME_PATTERN.test(name) ? name : fallback;
}

export function errorLogFields(error: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...safeErrorFields(error) };
  let digest: unknown;
  try {
    digest = (error as { digest?: unknown }).digest;
  } catch {
    digest = undefined;
  }
  if ((typeof digest === "string" && DIGEST_PATTERN.test(digest)) || (typeof digest === "number" && Number.isInteger(digest))) {
    fields.digest = digest;
  }
  return fields;
}

// True when the value holds anything the wrapper would change, so the
// common case (plain fields, no errors) passes the caller's own objects
// through. Unsure (a getter threw) counts as yes.
function needsSanitizing(value: unknown, depth: number, seen: Set<object>): boolean {
  if (typeof value === "string") return redactLogText(value) !== value;
  if (typeof value === "symbol") return safeSymbol(value) !== value;
  try {
    if (typeof value === "function") return !isPlainFunction(value);
    if (value === null || typeof value !== "object") return false;
    if (isErrorLike(value) || !isPlainContainer(value) || isOpaqueContainer(value) || depth >= MAX_DEPTH) return true;
    if (seen.has(value)) return false;
    seen.add(value);
    // Every own key, as util.inspect sees them: one it wouldn't copy (an
    // array's input, a hidden key), or a key that is data, means a copy.
    for (const key of Reflect.ownKeys(value)) {
      if (Array.isArray(value) && key === "length") continue;
      if (!isCopiedKey(value, key) || safeKey(key) !== key) return true;
      if (needsSanitizing(Reflect.get(value, key), depth + 1, seen)) return true;
    }
    // An array's holes read as undefined in the copy, as before.
    return false;
  } catch {
    return true;
  }
}

function sanitize(value: unknown, depth: number, copies: Map<object, unknown>): unknown {
  if (typeof value === "string") return redactLogText(value);
  if (typeof value === "symbol") return safeSymbol(value);
  try {
    if (typeof value === "function") return isPlainFunction(value) ? value : redactedObject(value);
    if (value === null || typeof value !== "object") return value;
    if (isErrorLike(value)) return errorLogFields(value);
    if (copies.has(value)) return copies.get(value);
    if (!isPlainContainer(value) || isOpaqueContainer(value)) return redactedObject(value);
    if (depth >= MAX_DEPTH) return { redacted: "TooDeep" };
    // An array: its indices only (not a match's input or groups).
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      copies.set(value, out);
      for (let i = 0; i < value.length; i += 1) out.push(sanitize(value[i], depth + 1, copies));
      return out;
    }
    // An object: its enumerable own keys, symbols too, each key redacted
    // as text. defineProperty, so a "__proto__" key stays a key.
    const out: Record<PropertyKey, unknown> = Object.create(Object.getPrototypeOf(value));
    copies.set(value, out);
    for (const key of Reflect.ownKeys(value)) {
      if (!isCopiedKey(value, key)) continue;
      const item = sanitize(Reflect.get(value, key), depth + 1, copies);
      Object.defineProperty(out, safeKey(key), { value: item, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return unloggable();
  }
}

export function sanitizeLogArg(value: unknown): unknown {
  try {
    if (!needsSanitizing(value, 0, new Set())) return value;
    return sanitize(value, 0, new Map());
  } catch {
    return unloggable();
  }
}

// The specifiers util.format replaces, each taking the next argument.
const FORMAT_SPECIFIERS = new Set(["s", "d", "i", "f", "j", "o", "O", "c"]);

// The indexes of the arguments after the format string (at formatIndex)
// that its specifiers take, as util.format reads them: "%%" takes none,
// and once the arguments run out the rest are left as they are.
function formatValueIndexes(format: string, formatIndex: number, count: number): Set<number> {
  const taken = new Set<number>();
  let next = formatIndex + 1;
  for (let i = 0; i < format.length - 1 && next < count; i += 1) {
    if (format[i] !== "%") continue;
    const specifier = format[i + 1];
    if (FORMAT_SPECIFIERS.has(specifier)) taken.add(next++);
    if (specifier === "%" || FORMAT_SPECIFIERS.has(specifier)) i += 1;
  }
  return taken;
}

// formatIndex: where the format string is (1 for console.assert).
export function sanitizeLogArgs(args: unknown[], formatIndex = 0): unknown[] {
  const out = args.map(sanitizeLogArg);
  const format = args[formatIndex];
  if (typeof format === "string" && format.includes("%") && out[formatIndex] === REDACTED_TEXT) {
    // Its values: every string after it, and whatever its specifiers take
    // (an object under %o, %O or %j, a number under %d), which Node would
    // otherwise print after REDACTED_TEXT.
    const taken = formatValueIndexes(format, formatIndex, args.length);
    return out.map((arg, i) => (i > formatIndex && (typeof arg === "string" || taken.has(i)) ? REDACTED_TEXT : arg));
  }
  return out;
}

// The arguments as the console method is to get them: as they are when
// the line they print fits in MAX_LOG_TEXT_LENGTH (measured without
// colors), else that line cut (see capLogText) as one string. Every part
// of the line is already clean, so it is only cut, not cleaned again.
// A line Node won't print (a passing assert) is left alone.
export function capLogArgs(method: (typeof CONSOLE_METHODS)[number], args: unknown[]): unknown[] {
  if (method === "assert") {
    if (args[0] || args.length < 2) return args;
    const line = format(...args.slice(1));
    return line.length > MAX_LOG_TEXT_LENGTH ? [args[0], capLogText(line)] : args;
  }
  if (method === "dir") {
    const options = typeof args[1] === "object" && args[1] !== null ? args[1] : {};
    const line = inspect(args[0], { ...options, customInspect: false, colors: false });
    return line.length > MAX_LOG_TEXT_LENGTH ? [capLogText(line)] : args;
  }
  const line = format(...args);
  return line.length > MAX_LOG_TEXT_LENGTH ? [capLogText(line)] : args;
}

// Wraps the console's methods once (a second call changes nothing).
// Returns whether this call installed them.
export function installSafeConsole(target: Console = console): boolean {
  const flags = target as unknown as Record<symbol, unknown>;
  if (flags[INSTALLED]) return false;
  for (const method of CONSOLE_METHODS) {
    const original = target[method] as unknown;
    if (typeof original !== "function") continue;
    const call = original as (...a: unknown[]) => unknown;
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const self = this ?? target;
      try {
        return call.apply(self, capLogArgs(method, sanitizeLogArgs(args, method === "assert" ? 1 : 0)));
      } catch {
        // Formatting threw (a toString that throws, under %s): a fixed
        // line instead, so the log call itself never throws.
        try {
          return call.apply(self, method === "assert" ? [Boolean(args[0]), UNLOGGABLE_LINE] : [UNLOGGABLE_LINE]);
        } catch {
          return undefined;
        }
      }
    };
    Object.defineProperty(wrapped, "name", { value: (original as { name: string }).name });
    (target as unknown as Record<string, unknown>)[method] = wrapped;
  }
  Object.defineProperty(flags, INSTALLED, { value: true });
  return true;
}
