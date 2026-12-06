// The one way server code turns a caught error into log fields.
//
// An error's message is not safe to log: drizzle's DrizzleQueryError is
// "Failed query: <sql>\nparams: <params>" (Clerk ids, emails, reading
// text, answers), and Postgres and Neon messages echo input too
// (`invalid input syntax for type uuid: "..."`, a connection string). So
// this keeps only:
// - name: the error's name (or its constructor's, when the name is the
//   generic "Error"), or the value's type for a non-Error. Identifier-like
//   names only.
// - code: a SQLSTATE, a Node or undici code, or a small integer (see
//   isSafeCode). Anything else (lowercase, mixed case, a phone number,
//   an id- or key-shaped value) is dropped.
// - causes: name and code of each error under it, nearest first, through
//   `cause` (drizzle, the AI SDK, fetch) or `sourceError` (Neon), at most
//   MAX_CAUSES deep, and cycle safe.
// - timedOut: true when any level is an abort or a timeout.
// - message: only for the app's own errors in MESSAGE_ALLOWED, and only
//   when the message is exactly one of FIXED_ERROR_MESSAGES.
// Never SQL, params, detail, hint, where, stacks, or the error stringified.
// Callers add their own ids (classId, readingId: app uuids).
//
// It never throws: callers log from catch blocks, and Next logs from its
// own error handling. A getter or proxy trap that throws (on name, code,
// cause, a revoked Proxy) gives that level the name UNLOGGABLE_NAME, and
// anything worse gives the minimal record { name: UNLOGGABLE_NAME,
// causes: [], timedOut: false }.

import { DrizzleQueryError } from "drizzle-orm";
import { DbReadTimeoutError } from "../db/read-timeout";
import { ClerkUserNoEmailError } from "./clerk-user-errors";
import { DeadlineError } from "./deadline";
import { FetchArticleError } from "./fetch-errors";
import { JoinCodeExhaustedError } from "./join-code";

export type SafeErrorLevel = { name: string; code?: string | number };

export type SafeErrorFields = SafeErrorLevel & {
  causes: SafeErrorLevel[];
  timedOut: boolean;
  message?: string;
};

export const MAX_CAUSES = 4;

// The name of a value whose getters or proxy traps threw while it was
// being read.
export const UNLOGGABLE_NAME = "UnloggableError";

// The only error messages a log may print: fixed text with no user
// input, matched exactly (never by prefix or pattern), here and in
// safe-console.ts's error lines. So a message with a label in it
// ("createReading: pre-check deadline passed") or text after it is
// dropped; only safe-console.ts keeps a label, in front of the class on
// a log line, and only a plain code name. Each is spelled out, so a change to a
// class's message drops it from the logs until it is listed here.
export const FIXED_ERROR_MESSAGES: ReadonlySet<string> = new Set([
  // A missing AI Gateway key.
  "AI_GATEWAY_API_KEY is not set",
  // DeadlineError (deadline.ts).
  "pre-check deadline passed",
  // DbReadTimeoutError (db/read-timeout.ts).
  "database read timed out",
  // JoinCodeExhaustedError (join-code.ts, MAX_ATTEMPTS 5).
  "Could not generate a unique join code in 5 attempts",
  // ClerkUserNoEmailError (clerk-user-errors.ts).
  "Clerk user has no email address",
  // FetchArticleError (fetch-errors.ts): one per FetchArticleErrorKind.
  "fetch article failed: invalid_url",
  "fetch article failed: blocked",
  "fetch article failed: timeout",
  "fetch article failed: too_large",
  "fetch article failed: not_html",
  "fetch article failed: http_error",
  "fetch article failed: extract_failed",
]);

// The classes whose message safeErrorFields keeps, when it is one of
// FIXED_ERROR_MESSAGES. QuestionWriterError and EffortCheckError are left
// out: their reason can quote a schema problem in the model's output.
const MESSAGE_ALLOWED = [
  DeadlineError,
  DbReadTimeoutError,
  JoinCodeExhaustedError,
  FetchArticleError,
  ClerkUserNoEmailError,
];

const NAME_PATTERN = /^[A-Za-z_$][\w$.]{0,79}$/;
// The code rule. A code is kept when it is:
// - an integer from 0 to 9999 (an HTTP status, an exit code), never a
//   longer number such as a phone number;
// - a SQLSTATE: exactly five digits or uppercase letters ("23505",
//   "57014", "40P01", "22P02");
// - or a named code under 40 characters ("ECONNRESET",
//   "UND_ERR_CONNECT_TIMEOUT", "ERR_HTTP2_STREAM_ERROR"): words of
//   uppercase letters joined by underscores, the first starting with a
//   letter. Digits only at a word's end (after its letters) or as a whole
//   word, at most MAX_CODE_DIGITS of them, and no word longer than
//   MAX_CODE_WORD letters. That drops a key or token: a digit between
//   letters ("AKIAIOSFODNN7EXAMPLE"), a long run of letters, or many
//   digits. An AWS key id prefix (AKIA, ASIA) on anything long is
//   dropped too.
const MAX_CODE_INTEGER = 9999;
const MAX_CODE_LENGTH = 39;
const MAX_CODE_DIGITS = 4;
const MAX_CODE_WORD = 20;
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const NAMED_CODE_PATTERN = /^[A-Z]+[0-9]*(_([A-Z]+[0-9]*|[0-9]+))*$/;
// An AWS access key id's prefixes: AKIA (a long-term key) and ASIA (a
// temporary one). Shared with the log text rule in safe-console.ts, which
// redacts a whole key id (the prefix and exactly 16 more) inside text; a
// code is held to more, any prefixed code of 12 or more.
export const AWS_KEY_ID_PREFIX = "(?:AKIA|ASIA)";
const KEY_ID_PATTERN = new RegExp(`^${AWS_KEY_ID_PREFIX}[A-Z0-9]{12,}$`);

export function isSafeCode(code: unknown): code is string | number {
  if (typeof code === "number") return Number.isInteger(code) && code >= 0 && code <= MAX_CODE_INTEGER;
  if (typeof code !== "string") return false;
  if (SQLSTATE_PATTERN.test(code)) return true;
  if (code.length > MAX_CODE_LENGTH || !NAMED_CODE_PATTERN.test(code) || KEY_ID_PATTERN.test(code)) return false;
  if ((code.match(/[0-9]/g)?.length ?? 0) > MAX_CODE_DIGITS) return false;
  return code.split("_").every((word) => word.replace(/[0-9]+$/, "").length <= MAX_CODE_WORD);
}

const TIMEOUT_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "ResponseAborted",
  "GatewayTimeoutError",
  "DeadlineError",
  // A database read past DB_READ_TIMEOUT_MS (src/db/read-timeout.ts).
  "DbReadTimeoutError",
]);

const TIMEOUT_CODES = new Set<string | number>([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ABORT_ERR",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  // query_canceled: a statement timeout.
  "57014",
]);

// An Error, a DOMException, or an Error from another realm (a vm context),
// which fails instanceof but keeps its [object Error] tag.
function isErrorLike(value: unknown): value is Error {
  return (
    value instanceof Error ||
    (typeof DOMException === "function" && value instanceof DOMException) ||
    Object.prototype.toString.call(value) === "[object Error]"
  );
}

const DRIZZLE_ENTITY_KIND = Symbol.for("drizzle:entityKind");

// By class, or by the shape its constructor gives it: a production build
// can bundle drizzle more than once (the instrumentation hook gets its own
// copy), so instanceof fails, and the class name is minified.
function isDrizzleQueryError(value: Error): boolean {
  if (value instanceof DrizzleQueryError) return true;
  const { query, params, message } = value as Error & { query?: unknown; params?: unknown };
  return typeof query === "string" && Array.isArray(params) && typeof message === "string" && message.startsWith("Failed query: ");
}

// The name rule on its own, for callers that log one level by name.
export function safeErrorName(value: unknown): string {
  try {
    return nameOf(value);
  } catch {
    return UNLOGGABLE_NAME;
  }
}

function nameOf(value: unknown): string {
  if (!isErrorLike(value)) return value === null ? "null" : typeof value;
  // DrizzleQueryError never sets its name, so it would read "Error".
  if (isDrizzleQueryError(value)) return "DrizzleQueryError";
  const own = value.name;
  const ctor = (value as unknown as { constructor?: Record<string | symbol, unknown> }).constructor;
  // Drizzle's other errors carry their kind on the class, across copies.
  const kind = ctor?.[DRIZZLE_ENTITY_KIND];
  if (own === "Error" && typeof kind === "string" && NAME_PATTERN.test(kind)) return kind;
  const ctorName = ctor?.name;
  if (own === "Error" && typeof ctorName === "string" && NAME_PATTERN.test(ctorName)) return ctorName;
  if (typeof own === "string" && NAME_PATTERN.test(own)) return own;
  return "Error";
}

function codeOf(value: unknown): string | number | undefined {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const { code } = value as { code?: unknown };
    if (isSafeCode(code)) return code;
  } catch {
    // A throwing getter or trap: no code.
  }
  return undefined;
}

function levelOf(value: unknown): SafeErrorLevel {
  const code = codeOf(value);
  return code === undefined ? { name: safeErrorName(value) } : { name: safeErrorName(value), code };
}

function isTimeout(value: unknown, level: SafeErrorLevel): boolean {
  if (TIMEOUT_NAMES.has(level.name)) return true;
  if (level.code !== undefined && TIMEOUT_CODES.has(level.code)) return true;
  try {
    return value instanceof FetchArticleError && value.kind === "timeout";
  } catch {
    return false;
  }
}

function nextOf(value: unknown): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const { cause, sourceError } = value as { cause?: unknown; sourceError?: unknown };
    return cause ?? sourceError;
  } catch {
    // A throwing getter or trap: the chain ends here.
    return undefined;
  }
}

// An allow-listed message, or none (also when reading it throws).
function allowedMessage(error: unknown): string | undefined {
  try {
    if (!MESSAGE_ALLOWED.some((allowed) => error instanceof allowed)) return undefined;
    const { message } = error as Error;
    return typeof message === "string" && FIXED_ERROR_MESSAGES.has(message) ? message : undefined;
  } catch {
    return undefined;
  }
}

export function safeErrorFields(error: unknown): SafeErrorFields {
  try {
    const top = levelOf(error);
    let timedOut = isTimeout(error, top);
    const causes: SafeErrorLevel[] = [];
    const seen = new Set<unknown>([error]);
    let current = nextOf(error);
    while (current != null && causes.length < MAX_CAUSES && !seen.has(current)) {
      seen.add(current);
      const level = levelOf(current);
      causes.push(level);
      timedOut ||= isTimeout(current, level);
      current = nextOf(current);
    }
    const fields: SafeErrorFields = { ...top, causes, timedOut };
    const message = allowedMessage(error);
    if (message !== undefined) fields.message = message;
    return fields;
  } catch {
    return { name: UNLOGGABLE_NAME, causes: [], timedOut: false };
  }
}
