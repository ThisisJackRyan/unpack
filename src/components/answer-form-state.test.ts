import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { EFFORT_CHECK_DEADLINE_MS } from "@/lib/ai/settings";
import { PRE_CHECK_DEADLINE_MS } from "@/lib/answer-check-guard";
import { soloSubmitMessage } from "@/lib/self-answers-core";
import { submitMessage } from "@/lib/submit-answers-core";
import { ANSWERS_STALE_MESSAGE, CHECK_TIMED_OUT_MESSAGE } from "@/lib/validate-answers";
import {
  APP_UPDATED_MESSAGE,
  APP_UPDATED_STATE,
  CHECK_NO_REPLY_MESSAGE,
  CLIENT_CHECK_TIMEOUT_MS,
  initialAnswerView,
  isAppUpdatedError,
  landedResult,
  newTryView,
  startedCheck,
  typedAnswer,
  isNextRedirect,
  NO_REPLY_STATE,
  rejectionLogFields,
  submitCheck,
  TIMED_OUT_STATE,
  withCheckFallback,
  type AnswerFormState,
  valuesForNewTry,
  type CheckRun,
} from "./answer-form-state";

// Stands in for next/navigation's unstable_rethrow: lets an error with a
// NEXT_ digest (redirect, not found) through, like Next's own check.
function rethrowNext(error: unknown) {
  const digest = (error as { digest?: unknown } | null)?.digest;
  if (typeof digest === "string" && digest.startsWith("NEXT_")) throw error;
}

function formWithAnswers() {
  const data = new FormData();
  data.set("answer:q1", "to see the snow");
  data.set("answer:q2", "it ran away");
  return data;
}

// The fallback logs the error; keep the test output clean, and let a test
// see what was logged.
function quietErrors(t: TestContext) {
  return t.mock.method(console, "error", () => {});
}

// A request the test settles by hand.
function deferred() {
  let resolve: (state: AnswerFormState) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<AnswerFormState>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Next's own error for a server action a deploy removed
// (next/dist/client/components/unrecognized-action-error.js).
class UnrecognizedActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnrecognizedActionError";
  }
}

describe("withCheckFallback", () => {
  it("passes the action's state through", async () => {
    const state: AnswerFormState = { message: "Some answers need a fix. Look below.", errors: { q1: "x" } };
    const action = withCheckFallback(async () => state, rethrowNext);
    assert.equal(await action({}, formWithAnswers()), state);
    // The server's timeout keeps its own message.
    const timedOut = withCheckFallback(async () => TIMED_OUT_STATE, rethrowNext);
    assert.equal((await timedOut({}, formWithAnswers())).message, CHECK_TIMED_OUT_MESSAGE);
  });

  it("turns a failed request (connection closed, 504) into the no-reply message, and logs the error only", async (t) => {
    const logged = quietErrors(t);
    for (const failure of [new TypeError("Failed to fetch"), new Error("An unexpected response was received from the server.")]) {
      const action = withCheckFallback(async () => {
        throw failure;
      }, rethrowNext);
      const state = await action({ errors: { q1: "old" } }, formWithAnswers());
      assert.equal(state, NO_REPLY_STATE);
      // No stale field errors, and nothing about the answers: the form
      // keeps them, as it does after any check that saved no try.
      assert.equal("errors" in state, false);
      assert.deepEqual(logged.mock.calls.at(-1)?.arguments, ["answer check rejected", { kind: "no_reply", name: failure.name }]);
    }
    assert.deepEqual(NO_REPLY_STATE, {
      message: "We couldn’t hear back. Your answers are still here. Reload the page to see if they were checked.",
    });
    // The form can't know whether the check was saved.
    assert.doesNotMatch(CHECK_NO_REPLY_MESSAGE, /didn’t use up a try/);
    assert.equal(TIMED_OUT_STATE.message, "That took too long. Try again. This didn’t use up a try.");
  });

  it("says unpack was updated when the server no longer has the action (a deploy since the page loaded)", async (t) => {
    quietErrors(t);
    const skew = new UnrecognizedActionError('Server Action "7f3a" was not found on the server.');
    const action = withCheckFallback(async () => {
      throw skew;
    }, rethrowNext);
    assert.equal(await action({}, formWithAnswers()), APP_UPDATED_STATE);
    assert.deepEqual(APP_UPDATED_STATE, { message: "unpack was just updated. Reload the page to keep going." });
    assert.equal(APP_UPDATED_MESSAGE, "unpack was just updated. Reload the page to keep going.");
  });

  it("leaves the posted answers alone", async (t) => {
    quietErrors(t);
    const data = formWithAnswers();
    const action = withCheckFallback(async () => {
      throw new TypeError("Failed to fetch");
    }, rethrowNext);
    await action({}, data);
    assert.deepEqual([...data.entries()], [
      ["answer:q1", "to see the snow"],
      ["answer:q2", "it ran away"],
    ]);
  });

  it("lets Next's redirect through, so a missing session still goes to /join", async (t) => {
    const logged = quietErrors(t);
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/join;307;" });
    const action = withCheckFallback(async () => {
      throw redirect;
    }, rethrowNext);
    await assert.rejects(action({}, formWithAnswers()), (e: unknown) => e === redirect);
    assert.equal(logged.mock.callCount(), 0);
  });

  describe("the client timeout", () => {
    it("stops waiting after CLIENT_CHECK_TIMEOUT_MS: the no-reply state, and the late result is ignored", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const request = deferred();
      const data = formWithAnswers();
      const action = withCheckFallback(() => request.promise, rethrowNext);
      let settled: AnswerFormState | undefined;
      const pending = action({}, data).then((s) => (settled = s));

      t.mock.timers.tick(CLIENT_CHECK_TIMEOUT_MS - 1);
      await Promise.resolve();
      assert.equal(settled, undefined, "still waiting just before the bound");

      t.mock.timers.tick(1);
      await pending;
      // The wrapper has returned, so submitCheck clears pending and the
      // button comes back.
      assert.equal(settled, NO_REPLY_STATE);
      assert.deepEqual([...data.entries()].length, 2, "the answers are untouched");

      // A late success, then a late failure: neither reaches the state.
      request.resolve({});
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, NO_REPLY_STATE);
    });

    it("a late rejection after the timeout is ignored too (no unhandled rejection, nothing logged)", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const logged = quietErrors(t);
      const request = deferred();
      const pending = withCheckFallback(() => request.promise, rethrowNext)({}, formWithAnswers());
      t.mock.timers.tick(CLIENT_CHECK_TIMEOUT_MS);
      assert.equal(await pending, NO_REPLY_STATE);
      request.reject(new TypeError("Failed to fetch"));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(logged.mock.callCount(), 0);
    });

    it("a result before the bound passes through, and the timer is cleared", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const request = deferred();
      const pending = withCheckFallback(() => request.promise, rethrowNext)({}, formWithAnswers());
      t.mock.timers.tick(CLIENT_CHECK_TIMEOUT_MS / 2);
      const state = { message: "x" };
      request.resolve(state);
      assert.equal(await pending, state);
      // Nothing left to fire.
      t.mock.timers.tick(CLIENT_CHECK_TIMEOUT_MS);
    });

    it("a rejection before the bound still maps to the fallback, and a redirect still passes", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      quietErrors(t);
      const failed = deferred();
      const pending = withCheckFallback(() => failed.promise, rethrowNext)({}, formWithAnswers());
      failed.reject(new TypeError("Failed to fetch"));
      assert.equal(await pending, NO_REPLY_STATE);

      const redirected = deferred();
      const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/join;307;" });
      const toJoin = withCheckFallback(() => redirected.promise, rethrowNext)({}, formWithAnswers());
      redirected.reject(redirect);
      await assert.rejects(toJoin, (e: unknown) => e === redirect);
    });

    it("waits past the server's worst case and stops well before the pages' maxDuration", () => {
      // The lookups, the check, then the commit, re-render, a cold start,
      // and the network: at least 15s for those.
      const serverWorstCase = PRE_CHECK_DEADLINE_MS + EFFORT_CHECK_DEADLINE_MS + 15_000;
      assert.ok(CLIENT_CHECK_TIMEOUT_MS >= serverWorstCase, `${CLIENT_CHECK_TIMEOUT_MS} >= ${serverWorstCase}`);
      for (const page of ["src/app/c/r/[readingId]/questions/page.tsx", "src/app/learn/r/[readingId]/questions/page.tsx"]) {
        const match = readFileSync(page, "utf8").match(/^export const maxDuration = (\d+);$/m);
        assert.ok(match, `${page} sets maxDuration`);
        assert.ok(CLIENT_CHECK_TIMEOUT_MS + 30_000 <= Number(match[1]) * 1000, `${page}: well under maxDuration`);
      }
    });
  });
});

describe("isAppUpdatedError", () => {
  it("matches Next 16's errors for a server action the server no longer has", () => {
    assert.ok(isAppUpdatedError(new UnrecognizedActionError('Server Action "abc" was not found on the server.')));
    assert.ok(
      isAppUpdatedError(
        new Error(
          "Failed to find Server Action. This request might be from an older or newer deployment.\nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action",
        ),
      ),
    );
    // A forwarded action's 404, text/plain.
    assert.ok(isAppUpdatedError(new Error("Server action not found.")));
  });

  it("doesn't match any other failure", () => {
    for (const other of [
      new TypeError("Failed to fetch"),
      new Error("An unexpected response was received from the server."),
      new Error("Internal Server Error"),
      "Failed to find Server Action",
      null,
      undefined,
    ]) {
      assert.equal(isAppUpdatedError(other), false, String(other));
    }
  });
});

describe("rejectionLogFields", () => {
  const PERSONAL = "FAKE answer text and fake@example.invalid";

  it("is the kind and an identifier-like name, never the message or stack", () => {
    assert.deepEqual(rejectionLogFields(new TypeError(PERSONAL)), { kind: "no_reply", name: "TypeError" });
    assert.deepEqual(rejectionLogFields(new UnrecognizedActionError('Server Action "abc" was not found on the server.')), {
      kind: "app_updated",
      name: "UnrecognizedActionError",
    });
    // A name that isn't identifier-like is dropped.
    assert.deepEqual(rejectionLogFields(Object.assign(new Error("x"), { name: PERSONAL })), { kind: "no_reply", name: "Error" });
    assert.deepEqual(rejectionLogFields(PERSONAL), { kind: "no_reply", name: "string" });
    assert.deepEqual(rejectionLogFields(null), { kind: "no_reply", name: "null" });
    assert.deepEqual(rejectionLogFields({ message: PERSONAL }), { kind: "no_reply", name: "object" });
    for (const value of [new Error(PERSONAL), Object.assign(new Error("x"), { name: PERSONAL }), PERSONAL]) {
      assert.doesNotMatch(JSON.stringify(rejectionLogFields(value)), /FAKE|example/);
    }
  });

  it("never throws, even when the error's getters do", () => {
    const hostile = new Error("x");
    Object.defineProperty(hostile, "name", {
      get() {
        throw new Error("boom");
      },
    });
    assert.deepEqual(rejectionLogFields(hostile), { kind: "no_reply", name: "object" });
  });

  it("no browser file reaches the server's safe-error-fields.ts or safe-console.ts, directly or through other imports", () => {
    const roots = ["src/components/answer-form-state.ts", "src/components/action-fallback.ts", ...useClientFiles("src")];
    const server = ["src/lib/safe-error-fields.ts", "src/lib/safe-console.ts"];
    const reached = importGraph(roots);
    // The walk follows imports: from answer-form-state.ts it gets to
    // validate-answers.ts, and from a server file to the server helpers.
    assert.ok(reached.has("src/lib/validate-answers.ts"));
    assert.ok(roots.includes("src/app/c/error.tsx"));
    assert.ok(importGraph(["src/lib/ai/errors.ts"]).has("src/lib/safe-error-fields.ts"));
    assert.ok(reached.has("src/app/teacher/classes/new/actions.ts"));
    for (const file of server) assert.equal(reached.has(file), false, `${file} is reached from a browser file`);
  });
});

// Every file under dir whose first statement is "use client".
function useClientFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name))
    .map((name) => join(dir, name))
    .filter((file) => /^\s*["']use client["']/.test(readFileSync(file, "utf8")));
}

// The files reached from roots through static imports and re-exports
// (relative and @/ paths, .ts, .tsx, or an index), skipping type-only
// ones, which never reach the bundle. Packages aren't followed, nor are a
// "use server" file's imports: the browser gets only a reference to each
// server action, never the file.
function importGraph(roots: string[]): Set<string> {
  const SPECIFIER = /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s*)?["']([^"']+)["']/gm;
  const DYNAMIC = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  const seen = new Set<string>();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    if (/^\s*["']use server["']/.test(text)) continue;
    for (const match of [...text.matchAll(SPECIFIER), ...text.matchAll(DYNAMIC)]) {
      const resolved = resolveImport(file, match[1]);
      if (resolved) queue.push(resolved);
    }
  }
  return seen;
}

function resolveImport(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = join("src", specifier.slice(2));
  else if (specifier.startsWith(".")) base = join(dirname(from), specifier);
  else return null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")];
  const found = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
  assert.ok(found, `${specifier} from ${from} not found`);
  return found;
}

describe("isNextRedirect", () => {
  it("matches Next's redirect digest only", () => {
    assert.ok(isNextRedirect(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/join;307;" })));
    assert.ok(isNextRedirect({ digest: "NEXT_REDIRECT;replace;/sign-in;303;" }));
    for (const other of [
      { digest: "NEXT_HTTP_ERROR_FALLBACK;404" },
      new Error("NEXT_REDIRECT"),
      new TypeError("Failed to fetch"),
      null,
      undefined,
    ]) {
      assert.equal(isNextRedirect(other), false, String(other));
    }
  });
});

describe("submitCheck", () => {
  // Records what the form would do with each handler.
  function recorder() {
    const events: string[] = [];
    const states: AnswerFormState[] = [];
    const errors: unknown[] = [];
    return {
      events,
      states,
      errors,
      on: {
        start: () => events.push("start"),
        result: (state: AnswerFormState) => {
          events.push("result");
          states.push(state);
        },
        error: (error: unknown) => {
          events.push("error");
          errors.push(error);
        },
      },
    };
  }

  it("starts, then applies the result and clears pending", async () => {
    const run: CheckRun = { seq: 0, pending: false };
    const r = recorder();
    const request = deferred();
    const done = submitCheck(run, () => request.promise, r.on);
    assert.deepEqual(r.events, ["start"]);
    assert.equal(run.pending, true);
    const state = { message: "x" };
    request.resolve(state);
    await done;
    assert.deepEqual(r.events, ["start", "result"]);
    assert.equal(r.states[0], state);
    assert.equal(run.pending, false);
  });

  it("refuses a second submit while one is running", async () => {
    const run: CheckRun = { seq: 0, pending: false };
    const r = recorder();
    const request = deferred();
    let calls = 0;
    const check = () => {
      calls += 1;
      return request.promise;
    };
    const first = submitCheck(run, check, r.on);
    await submitCheck(run, check, r.on);
    assert.equal(calls, 1);
    assert.deepEqual(r.events, ["start"]);
    request.resolve({});
    await first;
  });

  it("drops the result and the error of a superseded submit", async () => {
    const run: CheckRun = { seq: 0, pending: false };
    const r = recorder();
    const old = deferred();
    const oldDone = submitCheck(run, () => old.promise, r.on);
    // Something moved the sequence on (a newer submit).
    run.seq += 1;
    run.pending = false;
    old.resolve({ message: "late" });
    await oldDone;
    assert.deepEqual(r.events, ["start"]);

    const failed = deferred();
    const failedDone = submitCheck(run, () => failed.promise, r.on);
    run.seq += 1;
    failed.reject(new Error("late failure"));
    await failedDone;
    assert.deepEqual(r.events, ["start", "start"]);
  });

  it("with withCheckFallback: the timeout shows at the bound, and the late result never arrives", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const run: CheckRun = { seq: 0, pending: false };
    const r = recorder();
    const request = deferred();
    const check = withCheckFallback(() => request.promise, rethrowNext, 2_000);
    const done = submitCheck(run, () => check({}, formWithAnswers()), r.on);
    t.mock.timers.tick(2_000);
    await done;
    assert.deepEqual(r.states, [NO_REPLY_STATE]);
    assert.equal(run.pending, false, "the button comes back");
    request.resolve({ message: "late" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(r.states, [NO_REPLY_STATE]);
  });

  it("leaves a redirect to Next's router (stays pending) and passes other Next errors to the form", async () => {
    const run: CheckRun = { seq: 0, pending: false };
    const r = recorder();
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/join;307;" });
    await submitCheck(run, () => Promise.reject(redirect), r.on);
    assert.deepEqual(r.events, ["start"]);
    assert.equal(run.pending, true, "no flash of the idle form before the page goes");

    const fresh: CheckRun = { seq: 0, pending: false };
    const notFound = Object.assign(new Error("NEXT_HTTP_ERROR_FALLBACK;404"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    await submitCheck(fresh, () => Promise.reject(notFound), r.on);
    assert.equal(r.errors[0], notFound);
    assert.equal(fresh.pending, false);
  });
});

describe("valuesForNewTry", () => {
  const checked = { q1: "to see the snow", q2: "it ran away" };

  it("starts the new try from the answers just checked when nothing was typed since the submit", () => {
    assert.deepEqual(valuesForNewTry(checked, checked, false), checked);
    // Even when the boxes differ (restored drafts, say), no edit since the
    // submit means the checked answers win.
    assert.deepEqual(valuesForNewTry(checked, { q1: "older", q2: "" }, false), checked);
  });

  it("keeps what the student typed after the form gave up, when the late check lands", () => {
    const typed = { q1: "to see the snow, and play in it", q2: "it ran away" };
    assert.deepEqual(valuesForNewTry(checked, typed, true), typed);
  });

  it("fills a question the boxes don't have from the new try", () => {
    assert.deepEqual(valuesForNewTry(checked, { q1: "mine" }, true), { q1: "mine", q2: "it ran away" });
  });
});

describe("the answer form's view", () => {
  const sent = { q1: "to see the snow", q2: "it ran away" };
  const edit = "to see the snow, and to play in it";
  // The server's answer to a submit that a saved try overtook: the posted
  // answers no longer match the open questions ("stale").
  const staleRefusal: AnswerFormState = { message: submitMessage("stale") };

  it("the server reports an overtaken submit as stale, with the approved out-of-date message, on both pages", () => {
    assert.equal(submitMessage("stale"), ANSWERS_STALE_MESSAGE);
    assert.equal(soloSubmitMessage("stale"), ANSWERS_STALE_MESSAGE);
    assert.equal(ANSWERS_STALE_MESSAGE, "This page is out of date. Reload it and try again.");
  });

  // Give up, edit, resubmit; then the first check lands (a new try) and
  // the second is refused as out of date, in either order.
  function giveUpEditResubmit() {
    let view = initialAnswerView(1, { q1: "", q2: "" });
    view = typedAnswer(view, "q1", sent.q1);
    view = typedAnswer(view, "q2", sent.q2);
    view = startedCheck(view); // submit 1
    view = landedResult(view, NO_REPLY_STATE); // the form gives up
    assert.equal(view.result.message, CHECK_NO_REPLY_MESSAGE);
    view = typedAnswer(view, "q1", edit); // the student edits
    view = startedCheck(view); // submit 2, while check 1 still runs
    assert.deepEqual(view.result, {});
    assert.equal(view.edited, true, "a submit doesn't reset the edited flag");
    return view;
  }
  const edited = { q1: edit, q2: sent.q2 };

  it("the new try first, then the refusal: the edit is kept, then the out-of-date message shows over it", () => {
    // Check 1 lands: the page re-renders with try 2 (its answers are what
    // submit 1 sent).
    const { view, carried } = newTryView(giveUpEditResubmit(), 2, sent);
    assert.equal(view.tryNumber, 2);
    assert.deepEqual(view.values, edited);
    assert.deepEqual(carried, edited, "saved as the new try's drafts");
    const refused = landedResult(view, staleRefusal);
    assert.equal(refused.result.message, ANSWERS_STALE_MESSAGE);
    assert.deepEqual(refused.values, edited, "the edit is still in the box");
  });

  it("the refusal first, then the new try (what Chrome does): the message stays and the edit is kept", () => {
    // Check 2's refusal is plain state; check 1's re-render is a router
    // transition React holds until check 2 settled.
    const refused = landedResult(giveUpEditResubmit(), staleRefusal);
    assert.equal(refused.result.message, ANSWERS_STALE_MESSAGE);
    assert.equal(refused.edited, true, "a refusal didn't check the boxes");
    const { view, carried } = newTryView(refused, 2, sent);
    assert.equal(view.tryNumber, 2);
    assert.deepEqual(view.values, edited, "the edit is still in the box");
    assert.deepEqual(carried, edited);
    assert.equal(view.result.message, ANSWERS_STALE_MESSAGE, "the server's message stays");
  });

  it("a give-up with no edit: the late check's new try clears the no-reply message", () => {
    let view = initialAnswerView(1, sent);
    view = landedResult(startedCheck(view), NO_REPLY_STATE);
    const next = newTryView(view, 2, sent).view;
    assert.deepEqual(next.values, sent);
    assert.deepEqual(next.result, {}, "the old try's no-reply message is gone");
    const updated = newTryView(landedResult(startedCheck(initialAnswerView(1, sent)), APP_UPDATED_STATE), 2, sent).view;
    assert.deepEqual(updated.result, {});
  });

  it("the old way (edited reset on submit) lost the edit: the regression this guards", () => {
    // Resetting at submit, as the form used to:
    const view = { ...giveUpEditResubmit(), edited: false };
    assert.deepEqual(newTryView(view, 2, sent).view.values, sent);
  });

  it("a normal check: the saved check resets the flag, and the new try starts from its (cleaned) answers", () => {
    let view = initialAnswerView(1, { q1: "", q2: "" });
    view = typedAnswer(view, "q1", "a ");
    view = typedAnswer(view, "q2", "b");
    view = startedCheck(view);
    // Its result lands, then the re-render (as Chrome orders them).
    const landed = landedResult(view, {});
    assert.equal(landed.edited, false);
    const resultFirst = newTryView(landed, 2, { q1: "a", q2: "b" });
    assert.deepEqual(resultFirst.view.values, { q1: "a", q2: "b" });
    assert.equal(resultFirst.carried, null);
    // The other way round keeps what was sent, which is what was checked.
    const renderFirst = newTryView(view, 2, { q1: "a", q2: "b" });
    assert.deepEqual(landedResult(renderFirst.view, {}).values, { q1: "a ", q2: "b" });
  });

  it("only a saved check counts as checking the boxes", () => {
    for (const result of [NO_REPLY_STATE, APP_UPDATED_STATE, TIMED_OUT_STATE, staleRefusal, { errors: { q1: "Write an answer here first." } }, { limit: "Checking is paused." }]) {
      assert.equal(landedResult(typedAnswer(initialAnswerView(1, sent), "q1", edit), result).edited, true, JSON.stringify(result));
    }
    assert.equal(landedResult(typedAnswer(initialAnswerView(1, sent), "q1", edit), {}).edited, false);
  });

  it("a message that lands without a new try stays; a new check clears it", () => {
    let view = landedResult(startedCheck(initialAnswerView(1, sent)), TIMED_OUT_STATE);
    assert.equal(view.result.message, CHECK_TIMED_OUT_MESSAGE);
    view = startedCheck(view);
    assert.deepEqual(view.result, {});
  });
});

// The answer check's double-submit guard, end to end on the client side:
// the ref-held run refuses every extra click while a check runs, the
// button is disabled with a "Checking your answers…" label, and the boxes
// are read-only. The server adds its own (the effort check claim: a second
// submit while one runs is "busy", see submit-answers-core.ts).
describe("double submit", () => {
  it("a burst of clicks sends one check, and the next submit works once it lands", async () => {
    const run: CheckRun = { seq: 0, pending: false };
    const request = deferred();
    let calls = 0;
    const check = () => {
      calls += 1;
      return request.promise;
    };
    const on = { start: () => {}, result: () => {}, error: () => {} };
    const first = submitCheck(run, check, on);
    await Promise.all(Array.from({ length: 5 }, () => submitCheck(run, check, on)));
    assert.equal(calls, 1);
    request.resolve({});
    await first;
    assert.equal(run.pending, false);
    await submitCheck(run, async () => {
      calls += 1;
      return {};
    }, on);
    assert.equal(calls, 2);
  });

  it("the form disables the button, shows Checking your answers…, and guards on the ref", () => {
    const form = readFileSync("src/components/answer-form.tsx", "utf8");
    assert.match(form, /if \(run\.current\.pending\) return;/);
    assert.match(form, /disabled=\{pending\}/);
    assert.match(form, /\{pending \? "Checking your answers…" : "Check my answers"\}/);
    assert.match(form, /readOnly=\{pending\}/);
    assert.match(form, /aria-busy=\{pending\}/);
  });
});
