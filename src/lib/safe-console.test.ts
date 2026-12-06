import assert from "node:assert/strict";
import { Console } from "node:console";
import { after, describe, it } from "node:test";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";
import { runInNewContext } from "node:vm";
import { neon, neonConfig } from "@neondatabase/serverless";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import * as nextLog from "next/dist/build/output/log.js";
import { students } from "@/db/schema";
import { DbReadTimeoutError } from "@/db/read-timeout";
import { ClerkUserNoEmailError } from "./clerk-user-errors";
import { DeadlineError } from "./deadline";
import { FetchArticleError } from "./fetch-errors";
import { JoinCodeExhaustedError } from "./join-code";
import { hashSessionToken } from "./student-session-token";
import {
  CONSOLE_METHODS,
  errorLogFields,
  installSafeConsole,
  isErrorLike,
  capLogText,
  looksLikeErrorDump,
  MAX_DEPTH,
  MAX_LOG_TEXT_LENGTH,
  REDACTED_PART,
  REDACTED_TEXT,
  redactLogText,
  sanitizeLogArg,
  sanitizeLogArgs,
  TRUNCATED_MARKER,
} from "./safe-console";
import { FIXED_ERROR_MESSAGES, safeErrorFields } from "./safe-error-fields";

// Obviously fake values, never real people.
const CLERK_ID = "user_2FAKECLERKID123";
const LETTERS_CLERK_ID = "user_AbCdEfGhIjKlMnOpQrStUvWxYzA";
const TOKEN = "FAKE-session-token-for-tests";
const TOKEN_HASH = hashSessionToken(TOKEN);
const DETAIL = "FAKE-DETAIL-MARKER";
const HINT = "FAKE-HINT-MARKER";
const WHERE = "FAKE-WHERE-MARKER";
// AWS's own documentation example key ids, not real keys.
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const AWS_TEMP_KEY = "ASIAIOSFODNN7EXAMPLE";
// Joined by "_" to a scheme run of 65 or more before "://", as in the
// PR 36 review: [a-z0-9.+-] only, starting with a longer alphanumeric piece.
const LONG_SCHEME_RUN = "deploy7channel" + ".abc-def+g1".repeat(6);
const FORBIDDEN = [CLERK_ID, TOKEN, TOKEN_HASH, DETAIL, HINT, WHERE, "Failed query", "params:", "detail:", "hint:", "where:", "select"];

function assertClean(text: string) {
  for (const value of FORBIDDEN) assert.ok(!text.includes(value), `${value} in:\n${text}`);
}

// A real Node Console over a buffer, so the output is formatted exactly as
// the server's stderr would be.
function capturingConsole(): { target: Console; output: () => string } {
  let text = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  return { target: new Console({ stdout: stream, stderr: stream }), output: () => text };
}

// A real drizzle select by session hash, failing in Postgres with a Neon
// reply carrying detail, hint, and where, as the reviewer's repro did.
const realFetch = neonConfig.fetchFunction;
after(() => {
  neonConfig.fetchFunction = realFetch;
});
const db = drizzle(neon("postgresql://fake:fake@db.invalid/fake"));
async function failedSessionLookup(): Promise<DrizzleQueryError & { digest?: string }> {
  neonConfig.fetchFunction = async () =>
    new Response(
      JSON.stringify({
        message: `relation lookup failed for "${CLERK_ID}"`,
        code: "57P01",
        detail: DETAIL,
        hint: HINT,
        where: WHERE,
        severity: "FATAL",
      }),
      { status: 400, headers: { "content-type": "application/json" } },
    );
  try {
    await db.select().from(students).where(eq(students.sessionTokenHash, TOKEN_HASH)).limit(1);
  } catch (error) {
    assert.ok(error instanceof DrizzleQueryError);
    return error;
  }
  assert.fail("expected the query to fail");
}

describe("sanitizeLogArgs", () => {
  it("replaces an Error with its safe fields", () => {
    const error = Object.assign(new Error(`no row for ${CLERK_ID}`), { code: "23505" });
    assert.deepEqual(sanitizeLogArgs(["save failed", error]), ["save failed", { name: "Error", code: "23505", causes: [], timedOut: false }]);
  });

  it("keeps a digest that is a plain token, drops one with a path", () => {
    const error = Object.assign(new Error(CLERK_ID), { digest: "2753368539" });
    assert.deepEqual(sanitizeLogArg(error), { name: "Error", causes: [], timedOut: false, digest: "2753368539" });
    assert.equal(errorLogFields(Object.assign(new Error("x"), { digest: "2753368539@E394" })).digest, "2753368539@E394");
    assert.equal(errorLogFields(Object.assign(new Error("x"), { digest: 42 })).digest, 42);
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: `NEXT_REDIRECT;replace;/c/r/${CLERK_ID};307;` });
    assert.equal("digest" in errorLogFields(redirect), false);
    assert.equal("digest" in errorLogFields(Object.assign(new Error("x"), { digest: { id: CLERK_ID } })), false);
  });

  it("replaces Errors nested in objects and arrays, and keeps the rest", () => {
    const error = new Error(CLERK_ID, { cause: Object.assign(new Error(DETAIL), { code: "ETIMEDOUT" }) });
    const out = sanitizeLogArg({ readingId: "r1", attempts: [1, { error }], deep: { a: { b: { error } } } });
    const fields = { name: "Error", causes: [{ name: "Error", code: "ETIMEDOUT" }], timedOut: true };
    assert.deepEqual(out, { readingId: "r1", attempts: [1, { error: fields }], deep: { a: { b: { error: fields } } } });
    assertClean(format(out));
  });

  it("is cycle safe, and the cycle points at the sanitized copy", () => {
    const value: Record<string, unknown> = { error: new Error(CLERK_ID) };
    value.self = value;
    const out = sanitizeLogArg(value) as Record<string, unknown>;
    assert.equal(out.self, out);
    assert.deepEqual(out.error, { name: "Error", causes: [], timedOut: false });
    assertClean(format(out));
    const list: unknown[] = [new Error(CLERK_ID)];
    list.push(list);
    assertClean(format(sanitizeLogArg(list)));
  });

  it("treats error-like objects as errors: a stack, a name and a message, another realm", () => {
    const withStack = { stack: `Error: ${CLERK_ID}\n    at x (file.js:1:2)`, detail: DETAIL };
    const named = { name: "NeonDbError", message: `bad value ${CLERK_ID}`, hint: HINT };
    class LibraryFailure {
      name = "LibraryFailure";
      message = CLERK_ID;
    }
    const foreign = runInNewContext(`new RangeError(${JSON.stringify(CLERK_ID)})`);
    for (const value of [withStack, named, new LibraryFailure(), foreign, new DOMException(CLERK_ID, "AbortError")]) {
      assert.equal(isErrorLike(value), true);
      const out = sanitizeLogArg(value) as Record<string, unknown>;
      assert.equal("message" in out, false);
      assertClean(format(out));
    }
    assert.equal((sanitizeLogArg(foreign) as { name: string }).name, "RangeError");
  });

  it("passes other arguments through untouched", () => {
    const fields = { readingId: "0e3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b", ms: 12, words: ["a", "b"], nested: { ok: true } };
    const fn = function namedHelper() {};
    const args = ["createReading: insertReading failed", fields, 3, null, undefined, true, BigInt(10), fn];
    const out = sanitizeLogArgs(args);
    assert.deepEqual(out, args);
    out.forEach((value, i) => assert.equal(value, args[i]));
  });

  it("passes safeErrorFields output through as is, fixed message included", () => {
    const fields = { ...safeErrorFields(new JoinCodeExhaustedError()), classId: "c1" };
    assert.equal(sanitizeLogArg(fields), fields);
    const wrapped = { localError: { ...safeErrorFields(new Error(CLERK_ID)), status: 500 } };
    assert.equal(sanitizeLogArg(wrapped), wrapped);
  });

  it("redacts strings that look like an error dump, not normal log text", () => {
    const dumps = [
      `Failed query: select "students"."id" from "students" where "students"."session_token_hash" = $1\nparams: ${TOKEN_HASH},1`,
      `oops\n  detail: '${DETAIL}',\n  hint: '${HINT}'`,
      `NeonDbError: bad value ${CLERK_ID}`,
      `Error: ${CLERK_ID}\n    at Object.<anonymous> (/srv/app.js:10:5)`,
      `  [cause]: NeonDbError: ${CLERK_ID}`,
    ];
    for (const text of dumps) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT);
      assert.deepEqual(sanitizeLogArg({ text }), { text: REDACTED_TEXT });
    }
    for (const text of [
      "createReading: recordLinkFetch failed",
      "questions.generate",
      "AI Gateway is out of credits (402). Question writing and the effort check fail until credits are added.",
      "▲ Next.js 16.2.11",
      "Where is the class code?",
      "%s took %dms",
    ]) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(sanitizeLogArg(text), text);
    }
  });

  it("keeps harmless fixed text, and an Error line with an allow-listed message", () => {
    for (const text of [
      "Error: AI_GATEWAY_API_KEY is not set",
      "DeadlineError: pre-check deadline passed",
      "JoinCodeExhaustedError: Could not generate a unique join code in 5 attempts",
      "where: createReading",
      "  where: createReading",
      "createReading: insertReading failed",
      "join_blocked_config",
      "qa-create-action started run=self-network-ConnectionClosed-12",
      "readingId 0e3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b",
      "digest 2753368539@E394",
      "next@16.2.11 ready",
      "AI Gateway is not set up: no AI_GATEWAY_API_KEY and no Vercel OIDC token (VERCEL_OIDC_TOKEN unset and not running on Vercel).",
    ]) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(redactLogText(text), text, text);
      assert.equal(sanitizeLogArg(text), text, text);
    }
  });

  it("redacts every Error line whose message isn't exactly an allow-listed one", () => {
    for (const text of [
      // Letters only, but a name and a title.
      "TypeError: Student Maya Ro joined The Very Hungry Caterpillar",
      "TypeError: Failed to fetch",
      "AbortError: This operation was aborted",
      // An allow-listed message with text after it.
      "Error: AI_GATEWAY_API_KEY is not set for maya@x.com",
      "Error: AI_GATEWAY_API_KEY is not set extra",
      "Error: AI_GATEWAY_API_KEY is not set.",
      // Or before it.
      "Error: Maya AI_GATEWAY_API_KEY is not set",
      "Error:  AI_GATEWAY_API_KEY is not set",
      "Error: ",
      // One fine line does not keep another.
      "Error: AI_GATEWAY_API_KEY is not set\nTypeError: Student Maya Ro",
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("redacts a labeled error line whose message isn't exactly an allow-listed one", () => {
    for (const text of [
      "createReading: TypeError: Cannot read properties of undefined (reading 'Maya Ro')",
      "createReading: TypeError: Cannot read properties of Maya Ro",
      "Uncaught TypeError: Maya Ro is not a function",
      "Uncaught createReading: TypeError: Maya Ro is not a function",
      "[createReading] RangeError: Maya Ro is out of bounds",
      "createReading failed: TypeError: Maya Ro",
      "questions.generate: Error [ERR_FAKE]: Maya Ro",
      "note: TypeError: x",
      "Student Maya Ro, SyntaxError: Unexpected token",
      "x_TypeError: Maya Ro",
      // A fixed message under a class that isn't allowed in the line
      // still needs the whole line to be fixed text.
      "createReading: TypeError: DeadlineError: pre-check deadline passed",
      // A plain line first does not keep a labeled one after it.
      "where: createReading\ncreateReading: TypeError: Maya Ro",
      "createReading: DeadlineError: pre-check deadline passed\u2028createReading: TypeError: Maya Ro",
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(redactLogText(text), REDACTED_TEXT, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("keeps an allow-listed message behind a code-name label or Uncaught", () => {
    for (const text of [
      "createReading: DeadlineError: pre-check deadline passed",
      "Uncaught DbReadTimeoutError: database read timed out",
      "Uncaught createReading: DbReadTimeoutError: database read timed out",
      "questions.generate: FetchArticleError: fetch article failed: timeout",
      "join_code: JoinCodeExhaustedError: Could not generate a unique join code in 5 attempts",
      "  createReading: Error: AI_GATEWAY_API_KEY is not set",
      // Whitespace at the very end, a line break too.
      "createReading: DeadlineError: pre-check deadline passed ",
      "DbReadTimeoutError: database read timed out\n",
      "DbReadTimeoutError: database read timed out \r\n\t",
    ]) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(redactLogText(text), text, text);
      assert.equal(sanitizeLogArg(text), text, text);
    }
  });

  it("redacts text after an allow-listed message, labeled or not", () => {
    for (const text of [
      "DeadlineError: pre-check deadline passed for Maya Ro",
      "createReading: DeadlineError: pre-check deadline passed for Maya Ro",
      "Uncaught DbReadTimeoutError: database read timed out (Maya Ro)",
      "Uncaught createReading: DbReadTimeoutError: database read timed out.",
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("redacts more lines after an allow-listed message, even another allowed one", () => {
    for (const text of [
      "DeadlineError: pre-check deadline passed\nMaya Ro",
      "DeadlineError: pre-check deadline passed\n  Maya Ro",
      "DeadlineError: pre-check deadline passed\r\nmaya@x.com",
      "DeadlineError: pre-check deadline passed\rMaya Ro",
      "DeadlineError: pre-check deadline passed\u2028Maya Ro",
      "DeadlineError: pre-check deadline passed\u2029Maya Ro",
      "DeadlineError: pre-check deadline passed\n\nnote",
      "createReading: DeadlineError: pre-check deadline passed\nUncaught DbReadTimeoutError: database read timed out",
      // Or before it.
      "Maya Ro\nDeadlineError: pre-check deadline passed",
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(redactLogText(text), REDACTED_TEXT, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("treats any whitespace after the class's colon as an error line", () => {
    for (const space of ["\t", "\u00A0", "\n", "\r", "\v", "\f", "\u2003", "\u3000", "\u2028", "\uFEFF"]) {
      for (const text of [
        `TypeError:${space}Maya Ro`,
        `createReading: TypeError:${space}Maya Ro`,
        `Error [ERR_FAKE]:${space}Maya Ro`,
        // A fixed message is kept only after ": ".
        `DeadlineError:${space}pre-check deadline passed`,
      ]) {
        assert.equal(looksLikeErrorDump(text), true, JSON.stringify(text));
        assert.equal(sanitizeLogArg(text), REDACTED_TEXT, JSON.stringify(text));
      }
    }
  });

  it("redacts an allow-listed message behind a label that isn't a plain code name", () => {
    for (const text of [
      "Maya Ro: DeadlineError: pre-check deadline passed",
      // A capitalized word reads as a name.
      "Maya: DeadlineError: pre-check deadline passed",
      // Digits: a Clerk id or a token.
      `${CLERK_ID}: DeadlineError: pre-check deadline passed`,
      "maya@x.com: DeadlineError: pre-check deadline passed",
      "createReading failed: DeadlineError: pre-check deadline passed",
      "[createReading] DeadlineError: pre-check deadline passed",
      "Uncaught (in promise) DeadlineError: pre-check deadline passed",
      "a: b: DeadlineError: pre-check deadline passed",
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("still keeps plain text with colons and no error class", () => {
    for (const text of [
      "where: createReading",
      "questions.generate: done",
      "createReading: insertReading failed",
      "createReading: error: retrying",
      "Errors: none",
      "TypeError:no space",
      "TypeError:",
    ]) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(sanitizeLogArg(text), text, text);
    }
  });

  it("FIXED_ERROR_MESSAGES holds our own classes' messages exactly", () => {
    const own = [
      new DeadlineError(),
      new DbReadTimeoutError(1000),
      new JoinCodeExhaustedError(),
      new ClerkUserNoEmailError(),
      ...(["invalid_url", "blocked", "timeout", "too_large", "not_html", "http_error", "extract_failed"] as const).map(
        (kind) => new FetchArticleError(kind),
      ),
    ];
    for (const error of own) {
      assert.ok(FIXED_ERROR_MESSAGES.has(error.message), error.message);
      assert.equal(redactLogText(String(error)), String(error));
    }
    assert.equal(FIXED_ERROR_MESSAGES.size, own.length + 1);
  });

  it("redacts a bare Postgres message that can echo row values", () => {
    for (const text of [
      'duplicate key value violates unique constraint "teachers_email_unique"',
      "Key (email)=(fake@example.invalid) already exists.",
      'invalid input syntax for type uuid: "FAKE-not-a-uuid"',
      'invalid input value for enum role: "FAKE"',
      "Failing row contains (FAKE, Ada, L).",
      'new row for relation "students" violates check constraint "students_name_check"',
      'null value in column "first_name" of relation "students" violates not-null constraint',
      "value too long for type character varying(40)",
      'value "99999999999" is out of range for type integer',
      'syntax error at or near "FAKE"',
      'password authentication failed for user "fake_user"',
      'relation "FAKE" does not exist',
      "where: 'SQL statement \"select 1\"'",
      "where: PL/pgSQL function fake() line 3 at RAISE",
      "DETAIL:  Key (email)=(fake@example.invalid) already exists.",
      "NeonDbError: FAKE row 42",
      'Error: invalid value "FAKE"',
      "Error: no row for id 12",
      "Error: fetch failed: https://fake.example.invalid/x",
      `Error: no user for ${LETTERS_CLERK_ID}`,
    ]) {
      assert.equal(looksLikeErrorDump(text), true, text);
      assert.equal(sanitizeLogArg(text), REDACTED_TEXT, text);
    }
  });

  it("replaces URLs, emails, IPs, ids, and secrets inside other text", () => {
    const cases: [string, string][] = [
      ["link https://fake.example.invalid/path?q=1 skipped", `link ${REDACTED_PART} skipped`],
      ["db postgresql://fake:fake@db.invalid/fake down", `db ${REDACTED_PART} down`],
      ["see www.fake-blog.invalid/me", `see ${REDACTED_PART}`],
      ["from fake.person@example.invalid today", `from ${REDACTED_PART} today`],
      ["ip 203.0.113.7 refused", `ip ${REDACTED_PART} refused`],
      [`clerk ${CLERK_ID} missing`, `clerk ${REDACTED_PART} missing`],
      // A Clerk id with no digit at all.
      [`lookup ${LETTERS_CLERK_ID}`, `lookup ${REDACTED_PART}`],
      ["session sess_FakeSessionIdLettersOnly done", `session ${REDACTED_PART} done`],
      [`hash ${TOKEN_HASH}`, `hash ${REDACTED_PART}`],
      ["auth Bearer abc.def.ghi", `auth ${REDACTED_PART}`],
      ["key sk_live_FAKE1234567890", `key ${REDACTED_PART}`],
      ["webhook whsec_FAKEFAKEFAKE", `webhook ${REDACTED_PART}`],
      ["jwt eyJhbGciOi.eyJzdWIiOi.c2ln", `jwt ${REDACTED_PART}`],
      ["password=hunter2 rejected", `${REDACTED_PART} rejected`],
      ["api_key: FAKEKEY", REDACTED_PART],
    ];
    for (const [text, expected] of cases) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(redactLogText(text), expected, text);
      assert.equal(sanitizeLogArg(text), expected, text);
    }
  });

  it("replaces an AWS access key id (AKIA or ASIA and 16 more) alone, in text, in paths and queries", () => {
    const cases: [string, string][] = [
      [AWS_KEY, REDACTED_PART],
      [AWS_TEMP_KEY, REDACTED_PART],
      [`rotated ${AWS_KEY} today`, `rotated ${REDACTED_PART} today`],
      [`keys ${AWS_KEY},${AWS_TEMP_KEY}.`, `keys ${REDACTED_PART},${REDACTED_PART}.`],
      [`AWS_ACCESS_KEY_ID=${AWS_KEY}`, `AWS_ACCESS_KEY_ID=${REDACTED_PART}`],
      // Joined by "_" counts as apart (unlike \b).
      [`k_${AWS_KEY} and ${AWS_TEMP_KEY}_x`, `k_${REDACTED_PART} and ${REDACTED_PART}_x`],
      // A path or query without a scheme: the key only.
      [`GET /bucket/${AWS_KEY}/obj`, `GET /bucket/${REDACTED_PART}/obj`],
      [`?X-Amz-Credential=${AWS_TEMP_KEY}/20261205/us-east-1&x=1`, `?X-Amz-Credential=${REDACTED_PART}/20261205/us-east-1&x=1`],
      // A whole URL goes, as any URL does.
      [`fetch https://s3.invalid/b/${AWS_KEY}?k=${AWS_TEMP_KEY} failed`, `fetch ${REDACTED_PART} failed`],
      // Two keys joined are one longer token, taken by the token rule.
      [`id ${AWS_KEY}${AWS_TEMP_KEY}`, `id ${REDACTED_PART}`],
    ];
    for (const [text, expected] of cases) {
      assert.equal(looksLikeErrorDump(text), false, text);
      assert.equal(redactLogText(text), expected, text);
      assert.equal(sanitizeLogArg(text), expected, text);
    }
    // An error line is error text, as before.
    assert.equal(redactLogText(`TypeError: bad key ${AWS_KEY}`), REDACTED_TEXT);
  });

  it("leaves AWS near-misses to the other rules: no partial key id is cut out of a longer run", () => {
    // 15 after the prefix, 17 after it (a longer run, never a key id, and
    // never split into "[redacted]E" either), and lowercase: none is an
    // AWS key id, and each is too short for the token rule (24).
    for (const text of ["AKIAIOSFODNN7EXAMP", "ASIAIOSFODNN7EXAMPLE7", `${AWS_KEY}7`, "akiaiosfodnn7example", "AkiaIOSFODNN7EXAMPLE"]) {
      assert.equal(redactLogText(`id ${text} seen`), `id ${text} seen`, text);
    }
    // 17 and more, long enough for the token rule: taken whole.
    assert.equal(redactLogText(`id ${AWS_KEY}123456 seen`), `id ${REDACTED_PART} seen`);
  });

  it("redacts AWS key ids in object values and keys, through the console", () => {
    assert.deepEqual(sanitizeLogArg({ awsKey: AWS_KEY, note: `temp ${AWS_TEMP_KEY}`, list: [AWS_KEY] }), {
      awsKey: REDACTED_PART,
      note: `temp ${REDACTED_PART}`,
      list: [REDACTED_PART],
    });
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.warn({ awsKey: AWS_KEY, [AWS_TEMP_KEY]: 1, nested: { list: [`key ${AWS_KEY}`] } });
    target.error("aws key %s", AWS_TEMP_KEY);
    target.log(`creds ${AWS_KEY}`);
    target.dir({ awsKey: AWS_KEY });
    const text = output();
    assert.ok(!text.includes("IOSFODNN7EXAMPLE"), text);
    assert.ok(text.includes(REDACTED_PART), text);
  });

  it("a long scheme run joined by _ to an id or key before it leaves no piece of the id (PR 36 review)", () => {
    const cases = [
      { text: `client_9991636202_${LONG_SCHEME_RUN}://x`, secret: "9991636202" },
      { text: `sk_live_FAKE1234567890_${LONG_SCHEME_RUN}://x`, secret: "FAKE1234567890" },
      { text: `inv_FAKE1234567890_${LONG_SCHEME_RUN}://x`, secret: "FAKE1234567890" },
    ];
    for (const { text, secret } of cases) {
      for (const out of [redactLogText(text), redactLogText(`see ${text} now`), sanitizeLogArg({ text }) as Record<string, string>]) {
        const printed = typeof out === "string" ? out : out.text;
        assert.ok(!printed.includes(secret), `${text}\n-> ${printed}`);
        assert.ok(!printed.includes("://x"), printed);
      }
    }
    // The joined word and the URL go together, as one part.
    assert.equal(redactLogText(`client_9991636202_${LONG_SCHEME_RUN}://x`), REDACTED_PART);
    assert.equal(redactLogText(`see client_9991636202_${LONG_SCHEME_RUN}://x now`), `see ${REDACTED_PART} now`);
    assert.equal(redactLogText(`a.b-client_9991636202_${LONG_SCHEME_RUN}://x`), `a.b-${REDACTED_PART}`);
    // A long run not joined to a word is still taken from where it starts.
    const digits = "9".repeat(70);
    assert.equal(redactLogText(`at ${digits}://x end`), `at ${REDACTED_PART} end`);
    assert.equal(redactLogText(`at ${LONG_SCHEME_RUN}://x end`), `at ${REDACTED_PART} end`);
  });

  it("a 65+ scheme run joined by _ to a key or id leaks neither the key nor the URL (PR 36 review, follow-up)", () => {
    const prefixes = [
      { prefix: "client_9991636202_", secret: "9991636202" },
      { prefix: "sk_live_51HfakeFAKEfake00_", secret: "51Hfake" },
      { prefix: "inv_12345abc_", secret: "12345abc" },
    ];
    const runs = ["a".repeat(70), "a.b-".repeat(18), "9.b-".repeat(18), ".".repeat(70) + "ab", "ab+.".repeat(18)];
    for (const { prefix, secret } of prefixes) {
      for (const run of runs) {
        const text = `${prefix}${run}://host/path`;
        assert.equal(redactLogText(text), REDACTED_PART, text);
        for (const out of [redactLogText(`see ${text} now`), (sanitizeLogArg({ text }) as Record<string, string>).text]) {
          for (const piece of [secret, "host", "path"]) assert.ok(!out.includes(piece), `${text}\n-> ${out}`);
        }
        assert.equal(redactLogText(`see ${text} now`), `see ${REDACTED_PART} now`);
      }
    }
  });

  it("a real DrizzleQueryError never leaks its SQL, params, or Neon detail", async () => {
    const error = await failedSessionLookup();
    // The error really carries them (so the test means something).
    assert.ok(error.message.includes(TOKEN_HASH) && error.message.startsWith("Failed query:"));
    assert.ok(format(error).includes(DETAIL));
    error.digest = "2753368539";

    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error(error);
    target.error("⨯", error);
    target.error("%s", error);
    target.error(`wrapped: ${format(error)}`);
    target.warn({ error, sessionHash: "kept: not an error" });
    // eslint-disable-next-line unpack/no-raw-error-log -- a raw error through the wrapper, on purpose
    target.log([error]);
    target.info("x", error);
    target.debug(error);
    target.trace(error);
    target.dir(error);
    target.assert(false, error);
    const text = output();
    assertClean(text);
    assert.match(text, /DrizzleQueryError/);
    assert.match(text, /NeonDbError/);
    assert.match(text, /57P01/);
    assert.match(text, /2753368539/);
  });
});

describe("labeled error text through the console", () => {
  const NAME = "Maya Ro";

  it("logs an allowed class with a labeled message as safe fields, without the message", () => {
    const error = Object.assign(new DeadlineError(), { message: `createReading: pre-check deadline passed` });
    const labeledPii = Object.assign(new DbReadTimeoutError(1000), { message: `createReading: database read timed out for ${NAME}` });
    assert.deepEqual(sanitizeLogArg(error), { name: "DeadlineError", causes: [], timedOut: true });
    assert.equal("message" in (sanitizeLogArg(labeledPii) as object), false);

    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error(error);
    target.error("%s", error);
    target.error(labeledPii);
    const text = output();
    assert.ok(!text.includes("createReading"), text);
    assert.ok(!text.includes(NAME), text);
    assert.match(text, /DeadlineError/);
  });

  it("redacts a labeled line in a string argument and in an error-like object", () => {
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error(`createReading: TypeError: Cannot read properties of ${NAME}`);
    target.error("createReading failed:", `Uncaught TypeError: ${NAME} is not a function`);
    target.error("%s", `createReading: DeadlineError: pre-check deadline passed for ${NAME}`);
    target.warn({ where: "createReading", text: `[createReading] RangeError: ${NAME}` });
    target.error({ name: "TypeError", message: `createReading: ${NAME}` });
    const text = output();
    assert.ok(!text.includes(NAME), text);
    assert.ok(text.includes(REDACTED_TEXT));
    assert.ok(text.includes("createReading failed:"));
  });

  it("redacts the values of a format string that becomes error text", () => {
    assert.deepEqual(sanitizeLogArgs(["%s: TypeError: %s", "createReading", NAME, 3]), [REDACTED_TEXT, REDACTED_TEXT, REDACTED_TEXT, 3]);
    assert.deepEqual(sanitizeLogArgs([false, "createReading: TypeError: %s", NAME], 1), [false, REDACTED_TEXT, REDACTED_TEXT]);
    // A format string that is kept, or one with no "%", leaves the rest alone.
    assert.deepEqual(sanitizeLogArgs(["createReading: %s", "done"]), ["createReading: %s", "done"]);
    assert.deepEqual(sanitizeLogArgs(["TypeError: oops", "createReading"]), [REDACTED_TEXT, "createReading"]);

    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error("%s: TypeError: %s", "createReading", NAME);
    target.error("createReading: TypeError: Cannot read properties of %s", NAME);
    target.assert(false, "Uncaught TypeError: %s is not a function", NAME);
    target.error("createReading: DeadlineError: %s", "pre-check deadline passed");
    const text = output();
    assert.ok(!text.includes(NAME), text);
    // "%s" is not a fixed message, even when its value would be one.
    assert.ok(!text.includes("pre-check deadline passed"), text);
  });

  it("redacts the objects and numbers a redacted format string's specifiers take", () => {
    const student = { firstName: NAME };
    for (const specifier of ["%o", "%O", "%j"]) {
      assert.deepEqual(sanitizeLogArgs([`createReading: TypeError: ${specifier}`, student]), [REDACTED_TEXT, REDACTED_TEXT], specifier);
    }
    // Every specifier takes one argument, in order; %d, %i, %f take a
    // number (its value), %c one Node never prints.
    assert.deepEqual(sanitizeLogArgs(["TypeError: %d %i %f %c %s %o", 42, 7, 1.5, "color: red", NAME, student]), [
      REDACTED_TEXT,
      REDACTED_TEXT,
      REDACTED_TEXT,
      REDACTED_TEXT,
      REDACTED_TEXT,
      REDACTED_TEXT,
      REDACTED_TEXT,
    ]);
    // "%%" takes nothing, nor does an unknown specifier; an argument past
    // the specifiers is printed after the line, as before (strings aside).
    assert.deepEqual(sanitizeLogArgs(["TypeError: 100%% %x %o", student, { readingId: 7 }, 3]), [
      REDACTED_TEXT,
      REDACTED_TEXT,
      { readingId: 7 },
      3,
    ]);
    assert.deepEqual(sanitizeLogArgs([false, "Uncaught TypeError: %O", student, 5], 1), [false, REDACTED_TEXT, REDACTED_TEXT, 5]);
    // A format string that is kept leaves its values alone.
    assert.deepEqual(sanitizeLogArgs(["createReading: %o", { readingId: 7 }]), ["createReading: %o", { readingId: 7 }]);

    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error("createReading: TypeError: %o", student);
    target.error("createReading: TypeError: %O", student);
    target.error("createReading: TypeError: %j", student);
    target.warn("TypeError: %s %o", "x", { list: [NAME] });
    target.assert(false, "Uncaught TypeError: %o", student);
    const text = output();
    assert.ok(!text.includes(NAME), text);
    assert.ok(!text.includes("firstName"), text);
  });
});

describe("long text is cut before it is cleaned", () => {
  const WORD = "lorem ";
  const NAME = "Maya Ro";

  it("leaves text up to MAX_LOG_TEXT_LENGTH as it is", () => {
    const text = "x".repeat(MAX_LOG_TEXT_LENGTH);
    assert.equal(capLogText(text), text);
    assert.equal(redactLogText(text), text);
    assert.equal(sanitizeLogArg(text), text);
  });

  it("cuts longer text, ends it with the marker, and keeps it within the cap", () => {
    const text = WORD.repeat(5_000);
    const out = redactLogText(text);
    assert.ok(out.endsWith(TRUNCATED_MARKER), out.slice(-40));
    assert.ok(out.length <= MAX_LOG_TEXT_LENGTH, String(out.length));
    assert.ok(text.startsWith(out.slice(0, -TRUNCATED_MARKER.length)));
    assert.equal(sanitizeLogArg(text), out);
    // Cleaning it again changes nothing: the marker matches no rule.
    assert.equal(redactLogText(out), out);
    assert.equal(redactLogText(`see ${TRUNCATED_MARKER}`), `see ${TRUNCATED_MARKER}`);
  });

  it("drops the word the cut lands in, so no piece of a secret is left", () => {
    const end = MAX_LOG_TEXT_LENGTH - TRUNCATED_MARKER.length;
    const secrets = ["maya.ro.fake@example.invalid", "sk_live_FAKE1234567890abcdefXYZ", "eyJhbGciOi.eyJzdWIiOi.c2lnFAKE", TOKEN_HASH];
    for (const secret of secrets) {
      // Cut a few characters into the secret, at each place in it.
      for (let into = 1; into < secret.length; into += 1) {
        const prefix = WORD.repeat(end).slice(0, end - into - 1) + " ";
        const out = redactLogText(prefix + secret + WORD.repeat(20));
        assert.equal(out, prefix + TRUNCATED_MARKER, `${secret} cut after ${into}`);
      }
    }
    // A cut that lands on a space keeps the whole word before it.
    const exact = "a".repeat(end - 5) + " word" + " more".repeat(10);
    assert.equal(capLogText(exact), "a".repeat(end - 5) + " word" + TRUNCATED_MARKER);
    // A cut inside a word that runs from the start leaves nothing of it.
    assert.equal(redactLogText("k".repeat(100_000)), TRUNCATED_MARKER);
  });

  it("reads only the cut text: an error line past the cap is dropped with it", () => {
    assert.equal(redactLogText(`TypeError: ${NAME} ` + WORD.repeat(5_000)), REDACTED_TEXT);
    const out = redactLogText(WORD.repeat(5_000) + `TypeError: ${NAME}`);
    assert.ok(!out.includes(NAME) && out.endsWith(TRUNCATED_MARKER));
  });

  it("cuts long strings inside objects and keys", () => {
    const long = WORD.repeat(5_000);
    const out = sanitizeLogArg({ note: long, [long]: 1, list: [long] }) as Record<string, unknown>;
    assert.ok((out.note as string).endsWith(TRUNCATED_MARKER));
    assert.ok(((out.list as string[])[0] as string).endsWith(TRUNCATED_MARKER));
    assert.ok(Object.keys(out).every((key) => key.length <= MAX_LOG_TEXT_LENGTH));
  });

  it("cuts a whole printed line past the cap, however it is built", () => {
    const chunk = WORD.repeat(1_500);
    const calls: ((target: Console) => void)[] = [
      (target) => target.log(chunk, chunk, chunk),
      (target) => target.error("%s and %s and %s", chunk, chunk, chunk),
      (target) => target.warn({ a: chunk, b: chunk, c: chunk }),
      (target) => target.info(Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`item${i}`, i]))),
      (target) => target.dir({ a: chunk, b: chunk, c: chunk }, { depth: null }),
      (target) => target.assert(false, chunk, chunk),
    ];
    for (const call of calls) {
      const { target, output } = capturingConsole();
      installSafeConsole(target);
      call(target);
      const text = output();
      // dir prints the cut line as a quoted string; assert after its prefix.
      assert.ok(text.length <= MAX_LOG_TEXT_LENGTH + "Assertion failed: ".length + 3, `${call}: ${text.length}`);
      assert.ok(text.includes(TRUNCATED_MARKER), `${call}: ${text.slice(-60)}`);
    }
    // A short line is printed exactly as before.
    const short = capturingConsole();
    installSafeConsole(short.target);
    short.target.log("%s took %dms", "questions.generate", 12, { readingId: 7 });
    assert.equal(short.output(), "questions.generate took 12ms { readingId: 7 }\n");
    // A passing assert prints nothing, long or not.
    short.target.assert(true, chunk, chunk);
    assert.equal(short.output(), "questions.generate took 12ms { readingId: 7 }\n");
  });

  // Each of these took tens of seconds before the cap (the rules read a
  // long run from each character in it), and blocked the server meanwhile.
  const HUGE = 100_000;
  const hostile: [string, string][] = [
    ["no spaces", "a".repeat(HUGE)],
    ["no spaces, word starts", "a-".repeat(HUGE / 2)],
    ["line breaks", "\n".repeat(HUGE)],
    ["email-like", "a@a.".repeat(HUGE / 4)],
    ["email-like, no domain", "a.".repeat(HUGE / 2) + "@"],
    ["email-like, one @", "a".repeat(HUGE / 2) + "@" + "a".repeat(HUGE / 2)],
    ["emails, spaced", "maya.ro.fake@example.invalid ".repeat(HUGE / 29)],
    ["key-like, base64", "sk_live_" + "Ab9+/".repeat(HUGE / 5)],
    ["key-like, repeated prefix", "sk_live_".repeat(HUGE / 8)],
    ["key-like, hex", "0123456789abcdef".repeat(HUGE / 16)],
    ["key-like, bearer", "Bearer " + "Ab9_".repeat(HUGE / 4)],
    ["key-like, clerk ids", "user_".repeat(HUGE / 5)],
    ["key-like, mixed case", "aB".repeat(HUGE / 2)],
    ["urls", "a://".repeat(HUGE / 4)],
    ["urls, long schemes joined by _", (`client_9991636202_${LONG_SCHEME_RUN}://x `).repeat(HUGE / 103)],
    ["urls, long runs joined by _, unspaced", ("x_" + "a".repeat(70) + "://").repeat(HUGE / 75)],
    ["urls, long runs after a long _-joined word", "a_".repeat(HUGE / 4) + "a".repeat(70) + "://x " + "a_".repeat(HUGE / 4)],
    ["urls, a long scheme with many word starts", "_" + "a-".repeat(HUGE / 2) + "://x"],
    // AWS key ids.
    ["aws key ids, joined", AWS_KEY.repeat(HUGE / 20)],
    ["aws key ids, spaced", `${AWS_KEY} ${AWS_TEMP_KEY} `.repeat(HUGE / 42)],
    ["aws key ids, joined by _", `${AWS_KEY}_`.repeat(HUGE / 21)],
    ["aws prefix, long run", "AKIA" + "A1B2C3D4".repeat(HUGE / 8)],
    ["aws prefix, repeated", "ASIA".repeat(HUGE / 4)],
    // Error lines.
    ["error class at the end", "a".repeat(HUGE) + "Error"],
    ["error codes", "Error [".repeat(HUGE / 7)],
    ["spaces, then a class", " ".repeat(HUGE) + "TypeError"],
    ["labels", "x: ".repeat(HUGE / 3) + "TypeError: y"],
    ["database message", "Key (".repeat(HUGE / 5)],
  ];
  // A long run of token characters (a piece of a key, an email, a hash).
  const RAW_RUN = /[A-Za-z0-9+/_=@.-]{20,}/;

  // Each case through every way text reaches the rules: redactLogText,
  // sanitizeLogArgs (strings, in objects, in arrays), the wrapped console
  // (a string, a format and its values, dir, an error), safeErrorFields.
  it("cleans 100,000 characters of hostile text in well under 500ms, through every entry point", () => {
    for (const [name, text] of hostile) {
      const timed = (label: string, run: () => unknown) => {
        const start = performance.now();
        const result = run();
        const ms = performance.now() - start;
        assert.ok(ms < 500, `${name}: ${label} took ${Math.round(ms)}ms`);
        return result;
      };
      const out = timed("redactLogText", () => redactLogText(text)) as string;
      timed("looksLikeErrorDump", () => looksLikeErrorDump(text));
      const args = timed("sanitizeLogArgs", () => sanitizeLogArgs([text, { text }, [text]])) as unknown[];
      const { target, output } = capturingConsole();
      installSafeConsole(target);
      timed("console.error", () => target.error(text));
      timed("console.log with a format", () => target.log("%s: %o", text, { text }));
      timed("console.dir", () => target.dir({ text }));
      const error = Object.assign(new Error(text), { code: text, name: text, digest: text });
      const fields = timed("safeErrorFields", () => safeErrorFields(error));
      timed("errorLogFields", () => errorLogFields(error));
      timed("console.error(error)", () => target.error(error));

      assert.ok(out === REDACTED_TEXT || out.endsWith(TRUNCATED_MARKER), `${name}: ${out.slice(-40)}`);
      assert.ok(out.length <= MAX_LOG_TEXT_LENGTH, `${name}: ${out.length}`);
      assert.equal(args[0], out);
      for (const printed of [out, output(), JSON.stringify(fields)]) {
        assert.ok(!RAW_RUN.test(printed.replaceAll(REDACTED_PART, " ")), `${name}: ${RAW_RUN.exec(printed)?.[0].slice(0, 40)}`);
      }
    }
  });
});

describe("sanitizeLogArg: Map, Set, Date, and class instances", () => {
  it("logs a Map or Set as its class name and size, never its contents", () => {
    const map = new Map<string, unknown>([
      ["fake@example.invalid", { clerkId: CLERK_ID }],
      ["error", new Error(DETAIL)],
    ]);
    const set = new Set(["fake@example.invalid", CLERK_ID]);
    assert.deepEqual(sanitizeLogArg(map), { redacted: "Map", size: 2 });
    assert.deepEqual(sanitizeLogArg(set), { redacted: "Set", size: 2 });
    assert.deepEqual(sanitizeLogArg(new WeakMap()), { redacted: "WeakMap" });
    class Students extends Map<string, string> {}
    assert.deepEqual(sanitizeLogArg(new Students([["k", CLERK_ID]])), { redacted: "Students", size: 1 });
    const out = sanitizeLogArgs(["x", map, { nested: [set] }]);
    assert.deepEqual(out, ["x", { redacted: "Map", size: 2 }, { nested: [{ redacted: "Set", size: 2 }] }]);
    assertClean(format(...out));
    assert.doesNotMatch(format(...out), /example\.invalid/);
  });

  it("logs a class instance as its class name only, whatever its fields", () => {
    class Box {
      token = TOKEN;
      email = "fake@example.invalid";
      error = new Error(CLERK_ID);
    }
    assert.deepEqual(sanitizeLogArg(new Box()), { redacted: "Box" });
    assert.deepEqual(sanitizeLogArg(new Date(0)), { redacted: "Date" });
    assert.deepEqual(sanitizeLogArg(new URL("https://fake.example.invalid/a?b=1")), { redacted: "URL" });
    assert.deepEqual(sanitizeLogArg(Object.create({ inherited: TOKEN })), { redacted: "Object" });
    // A constructor name that isn't identifier-like is dropped.
    const odd = Object.create({ constructor: { name: CLERK_ID + " fake@example.invalid" } });
    assert.deepEqual(sanitizeLogArg(odd), { redacted: "Object" });
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error("x", new Box(), { box: new Box() });
    target.dir(new Box(), { depth: null });
    assertClean(output());
    assert.doesNotMatch(output(), /example\.invalid/);
  });

  it("keeps a plain null-prototype object as it is", () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { readingId: "r1" });
    assert.equal(sanitizeLogArg(bare), bare);
  });
});

describe("sanitizeLogArg never throws", () => {
  const throwing = () => {
    throw new Error(`boom ${CLERK_ID}`);
  };

  it("a throwing getter on a plain object", () => {
    const value = { readingId: "r1" } as Record<string, unknown>;
    Object.defineProperty(value, "secret", { enumerable: true, get: throwing });
    assert.deepEqual(sanitizeLogArg(value), { redacted: "Unloggable" });
    assert.deepEqual(sanitizeLogArg({ ok: 1, inner: value }), { ok: 1, inner: { redacted: "Unloggable" } });
  });

  it("a revoked Proxy, at the top or nested", () => {
    const { proxy, revoke } = Proxy.revocable({ a: 1 }, {});
    revoke();
    assert.deepEqual(sanitizeLogArg(proxy), { redacted: "Unloggable" });
    assert.deepEqual(sanitizeLogArg({ inner: proxy }), { inner: { redacted: "Unloggable" } });
    assert.deepEqual(safeErrorFields(proxy), { name: "UnloggableError", causes: [], timedOut: false });
  });

  it("an Error whose name, code, cause, or message getter throws", () => {
    for (const field of ["name", "code", "cause", "message", "stack", "digest", "sourceError"]) {
      const error = new Error(CLERK_ID);
      Object.defineProperty(error, field, { get: throwing });
      const out = sanitizeLogArg(error) as Record<string, unknown>;
      assert.equal(typeof out.name, "string", field);
      assert.ok(Array.isArray(out.causes), field);
      assertClean(format(out));
      assert.doesNotThrow(() => safeErrorFields(error), field);
    }
    const badName = new Error("x");
    Object.defineProperty(badName, "name", { get: throwing });
    assert.equal((safeErrorFields(badName) as { name: string }).name, "UnloggableError");
    const badCause = Object.assign(new Error("x"), { code: "23505" });
    Object.defineProperty(badCause, "cause", { get: throwing });
    assert.deepEqual(safeErrorFields(badCause), { name: "Error", code: "23505", causes: [], timedOut: false });
  });

  it("a proxy whose traps throw, and a Symbol.toStringTag getter that throws", () => {
    const trap = new Proxy(new Error(CLERK_ID), { get: throwing, getPrototypeOf: throwing });
    assert.doesNotThrow(() => sanitizeLogArg(trap));
    assertClean(format(sanitizeLogArg(trap)));
    const tagged = { [Symbol.toStringTag]: undefined } as Record<PropertyKey, unknown>;
    Object.defineProperty(tagged, Symbol.toStringTag, { get: throwing });
    assert.doesNotThrow(() => sanitizeLogArg(tagged));
    assert.doesNotThrow(() => safeErrorFields(tagged));
  });

  it("a toString that throws: the wrapped console still logs, and never throws", () => {
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    class Loud {
      toString(): string {
        return throwing();
      }
    }
    const plain = { toString: throwing };
    assert.doesNotThrow(() => target.error("%s", new Loud()));
    assert.doesNotThrow(() => target.error("%s", plain));
    assert.doesNotThrow(() => target.assert(false, "%s", plain));
    const errorWithToString = Object.assign(new Error(CLERK_ID), { toString: throwing });
    assert.doesNotThrow(() => target.error("%s", errorWithToString));
    const text = output();
    assertClean(text);
    assert.match(text, /Loud/);
    assert.match(text, /unloggable log line/);
  });
});

describe("sanitizeLogArg: everything util.inspect prints", () => {
  const EMAIL = "maya@x.com";
  const SECRET = "SEKRIT";
  const URL_TEXT = "https://x.com";

  // What the wrapped console prints for these arguments, in each of the
  // ways a line is formatted.
  function printed(...args: unknown[]): string {
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.error(...args);
    target.error("%o", args[0]);
    target.dir(args[0], { depth: null, showHidden: true });
    return output();
  }

  function assertNotPrinted(text: string, ...values: string[]) {
    for (const value of values) assert.ok(!text.includes(value), `${value} in:\n${text}`);
  }

  it("a RegExp match array: its indices only, never its input or groups", () => {
    const match = `Once upon a time ${SECRET} reading text ${URL_TEXT}`.match(new RegExp("(?<word>Once)"));
    assert.ok(match);
    assert.ok(inspect(match).includes(SECRET), "the raw match prints its input");
    assert.deepEqual(sanitizeLogArg(match), ["Once", "Once"]);
    assertNotPrinted(printed(match), SECRET, URL_TEXT, "upon a time");
    assertNotPrinted(printed({ found: match }), SECRET, URL_TEXT);
    // Any other own property on an array.
    const list = Object.assign(["a"], { email: EMAIL });
    assert.deepEqual(sanitizeLogArg(list), ["a"]);
    assertNotPrinted(printed(list), EMAIL);
  });

  it("symbol-keyed values, and symbol keys and values with data in the description", () => {
    const keyed = { ok: 1, [Symbol("k")]: EMAIL };
    assertNotPrinted(printed(keyed), EMAIL);
    const described = { [Symbol(EMAIL)]: 1, value: Symbol(`for ${EMAIL}`), list: [Symbol(SECRET + "1")] };
    const out = printed(described);
    assertNotPrinted(out, EMAIL, SECRET);
    assert.ok(out.includes(`Symbol(${REDACTED_PART})`), out);
    assert.equal(String(sanitizeLogArg(Symbol(EMAIL))), `Symbol(${REDACTED_PART})`);
    assertNotPrinted(printed(Symbol(EMAIL)), EMAIL);
    // A plain name is kept.
    const tag = Symbol("readingTag");
    assert.equal(sanitizeLogArg(tag), tag);
    const named = { [tag]: 1 };
    assert.equal(sanitizeLogArg(named), named);
  });

  it("data in object keys is redacted as text", () => {
    assertNotPrinted(printed({ [EMAIL]: 1 }), EMAIL);
    assert.deepEqual(sanitizeLogArg({ [EMAIL]: 1, readingId: "r1" }), { [REDACTED_PART]: 1, readingId: "r1" });
    assertNotPrinted(printed({ nested: { [`Error: ${SECRET}`]: true } }), SECRET);
    // A "__proto__" key stays a plain key in the copy.
    const parsed = JSON.parse(`{"__proto__": {"x": "${EMAIL}"}, "y": 1}`);
    const copy = sanitizeLogArg(parsed) as Record<string, unknown>;
    assert.equal(Object.getPrototypeOf(copy), Object.prototype);
    assertNotPrinted(printed(parsed), EMAIL);
  });

  it("a function with own properties, or a name that is data", () => {
    const f = Object.assign(function f() {}, { email: EMAIL });
    assert.ok(inspect(f).includes(EMAIL), "the raw function prints its fields");
    assert.deepEqual(sanitizeLogArg(f), { redacted: "Function" });
    assertNotPrinted(printed(f), EMAIL);
    assertNotPrinted(printed({ handler: f }), EMAIL);
    const named = { [EMAIL]: () => {} }[EMAIL];
    assertNotPrinted(printed(named), EMAIL);
    class WithStatic {
      static email = EMAIL;
    }
    assertNotPrinted(printed(WithStatic), EMAIL);
    // A plain function, an arrow, a class, and a bound function pass as
    // they are.
    for (const plain of [function helper() {}, () => {}, class Plain {}, function g() {}.bind(null), async () => {}]) {
      assert.equal(sanitizeLogArg(plain), plain);
    }
  });

  it("a plain object with its own inspect.custom: redacted, and never called", () => {
    let called = false;
    const custom = {
      [inspect.custom]: () => {
        called = true;
        return `custom ${EMAIL}`;
      },
    };
    assert.deepEqual(sanitizeLogArg(custom), { redacted: "Object" });
    assertNotPrinted(printed(custom), EMAIL);
    assertNotPrinted(printed({ inner: custom }), EMAIL);
    const list = Object.assign([1], { [inspect.custom]: () => EMAIL });
    assertNotPrinted(printed(list), EMAIL);
    assert.equal(called, false);
  });

  it("a non-enumerable own key (shown by showHidden) is dropped", () => {
    const hidden = { ok: 1 };
    Object.defineProperty(hidden, "email", { value: EMAIL, enumerable: false });
    assert.deepEqual(sanitizeLogArg(hidden), { ok: 1 });
    assertNotPrinted(printed(hidden), EMAIL);
  });

  it("a Proxy, whose target util.inspect prints past its traps", () => {
    const masked = new Proxy({ email: EMAIL }, { ownKeys: () => [] });
    assert.ok(inspect(masked).includes(EMAIL), "the raw proxy prints its target");
    assert.deepEqual(sanitizeLogArg(masked), { redacted: "Object" });
    assertNotPrinted(printed(masked), EMAIL);
    assertNotPrinted(printed(new Proxy(Object.assign(() => {}, { email: EMAIL }), { ownKeys: () => ["length", "name"] })), EMAIL);
  });
});

describe("sanitizeLogArg depth", () => {
  // A chain of plain objects: depth 0 is the argument itself.
  function nested(levels: number, leaf: unknown): Record<string, unknown> {
    let value: unknown = leaf;
    for (let i = 0; i < levels; i += 1) value = { next: value };
    return value as Record<string, unknown>;
  }
  function at(value: unknown, levels: number): unknown {
    let current = value;
    for (let i = 0; i < levels; i += 1) current = (current as Record<string, unknown>).next;
    return current;
  }

  it("walks plain objects down to MAX_DEPTH - 1, keeping their contents", () => {
    assert.equal(MAX_DEPTH, 5);
    const value = nested(MAX_DEPTH - 1, { readingId: "r1" });
    assert.equal(sanitizeLogArg(value), value);
  });

  it("an error at MAX_DEPTH, and past it, still becomes its safe fields or the marker", () => {
    const atLimit = sanitizeLogArg(nested(MAX_DEPTH, new Error(CLERK_ID)));
    assert.deepEqual(at(atLimit, MAX_DEPTH), { name: "Error", causes: [], timedOut: false });
    const past = sanitizeLogArg(nested(MAX_DEPTH + 3, new Error(CLERK_ID)));
    assert.deepEqual(at(past, MAX_DEPTH), { redacted: "TooDeep" });
    assertClean(inspect(past, { depth: null }));
  });

  it("a plain object at MAX_DEPTH is never printed as it is", () => {
    const value = nested(MAX_DEPTH, { email: "fake@example.invalid", token: TOKEN });
    const out = sanitizeLogArg(value);
    assert.notEqual(out, value);
    assert.deepEqual(at(out, MAX_DEPTH), { redacted: "TooDeep" });
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    target.dir(nested(MAX_DEPTH + 10, new Error(CLERK_ID)), { depth: null });
    target.log("%o", nested(MAX_DEPTH + 1, { token: TOKEN }));
    assertClean(output());
  });

  it("a cycle at and past the limit", () => {
    const deep = nested(MAX_DEPTH + 2, null);
    (at(deep, MAX_DEPTH + 1) as Record<string, unknown>).next = deep;
    (at(deep, 2) as Record<string, unknown>).error = new Error(CLERK_ID);
    const out = sanitizeLogArg(deep);
    assertClean(inspect(out, { depth: null }));
    assert.deepEqual(at(out, MAX_DEPTH), { redacted: "TooDeep" });
    // A cycle inside the limit points at the copy.
    const short = nested(MAX_DEPTH - 2, null);
    (at(short, MAX_DEPTH - 3) as Record<string, unknown>).loop = short;
    (short as Record<string, unknown>).error = new Error(CLERK_ID);
    const copy = sanitizeLogArg(short) as Record<string, unknown>;
    assert.equal((at(copy, MAX_DEPTH - 3) as Record<string, unknown>).loop, copy);
  });
});

describe("installSafeConsole", () => {
  it("wraps each method once, however often it is called", () => {
    const { target } = capturingConsole();
    const before = CONSOLE_METHODS.map((m) => target[m]);
    assert.equal(installSafeConsole(target), true);
    const wrapped = CONSOLE_METHODS.map((m) => target[m]);
    wrapped.forEach((fn, i) => assert.notEqual(fn, before[i]));
    assert.equal(installSafeConsole(target), false);
    CONSOLE_METHODS.forEach((m, i) => assert.equal(target[m], wrapped[i]));
  });

  it("works on a detached method", () => {
    const { target, output } = capturingConsole();
    installSafeConsole(target);
    const { error } = target;
    error(new Error(CLERK_ID));
    assertClean(output());
    assert.match(output(), /name: 'Error'/);
  });

  it("covers Next's own logger (log.error, as in base-server logError and router-server)", async () => {
    const error = await failedSessionLookup();
    const lines: string[] = [];
    const saved = { error: console.error, warn: console.warn, log: console.log };
    // A stand-in for the real stderr writer, then the wrapper on top, as
    // register() leaves the global console.
    console.error = (...args: unknown[]) => lines.push(format(...args));
    console.warn = (...args: unknown[]) => lines.push(format(...args));
    console.log = (...args: unknown[]) => lines.push(format(...args));
    try {
      installSafeConsole(console);
      nextLog.error(error);
      nextLog.error("unhandledRejection: ", error);
      nextLog.warn(error);
    } finally {
      Object.assign(console, saved);
    }
    const text = lines.join("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[0], /⨯/);
    assert.match(text, /DrizzleQueryError/);
    assertClean(text);
  });
});
