import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CLAIM_STALE_SECONDS,
  claimOutcome,
  claimStatements,
  commitStatements,
  ensureStudentQuestionsWith,
  generationStateFromRow,
  generationStateStatement,
  getOrCreateStudentQuestionsWith,
  releaseStatement,
  STUDENT_GENERATION_CALL_LIMIT,
  STUDENT_GENERATION_THROTTLED_MESSAGE,
  throttledUntilStatement,
  STUDENT_GENERATION_WINDOW_LIMIT,
  STUDENT_GENERATION_WINDOW_MINUTES,
  STUDENT_SETS_LIMITED_MESSAGE,
  STUDENT_SETS_PER_READING_LIMIT,
  studentContextStatement,
  studentFacingResult,
  takeOverOutcome,
  takeOverStatements,
  type StudentQuestion,
  type StudentQuestionsResult,
  type StudentQuestionStore,
  type StudentQuestionWriter,
  failureCounts,
} from "./student-questions-core";
import { QuestionWriterError } from "./ai/questions";
import { QUESTION_WRITE_DEADLINE_MS } from "./ai/settings";
import { gatewayErrors, retried } from "./ai/test-fixtures";

const READING = "r1";
const STUDENT = "s1";
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

// In-memory store with the same rules as the Postgres one: claim is an
// atomic insert-if-absent under the per-reading cap and the "Try again"
// throttle (the reading lock makes the counts and insert one step), and
// a claim or takeover records its model call; commit is all-or-nothing on
// the token. Every call yields first, so concurrent callers interleave.
// Time is in seconds. `calls` holds every call row's time (the window
// counts them all); `givenBack` counts the rows a refund marked, which
// the lifetime limit skips.
function fakeStore(options: { published?: boolean; inClass?: boolean; count?: number } = {}) {
  const claims = new Map<string, { token: string; status: "pending" | "done"; claimedAt: number }>();
  const questions = new Map<string, StudentQuestion[]>();
  const calls = new Map<string, number[]>();
  const givenBack = new Map<string, number>();
  let now = 0;
  const throttle = (k: string) => {
    const times = calls.get(k) ?? [];
    if (times.length - (givenBack.get(k) ?? 0) >= STUDENT_GENERATION_CALL_LIMIT) return "calls_used_up" as const;
    const recent = times.filter((t) => t > now - STUDENT_GENERATION_WINDOW_MINUTES * 60).length;
    if (recent >= STUDENT_GENERATION_WINDOW_LIMIT) return "throttled" as const;
    return null;
  };
  const record = (k: string) => calls.set(k, [...(calls.get(k) ?? []), now]);
  let ids = 0;
  const key = (r: string, s: string) => `${r}:${s}`;
  const store: StudentQuestionStore = {
    async loadContext() {
      await tick();
      if (options.published === false) return { status: "not_found" };
      if (options.inClass === false) return { status: "not_allowed" };
      return {
        status: "ok",
        context: { bodyText: "text", gradeLevel: "4", questionCount: options.count ?? 3 },
      };
    },
    async readQuestions(r, s) {
      await tick();
      return questions.get(key(r, s)) ?? [];
    },
    async claim(r, s, token, limit) {
      await tick();
      if (claims.has(key(r, s))) return "exists";
      const held = [...claims.keys()].filter((k) => k.startsWith(`${r}:`)).length;
      if (held >= limit) return "limit_reached";
      const refused = throttle(key(r, s));
      if (refused) return refused;
      claims.set(key(r, s), { token, status: "pending", claimedAt: now });
      record(key(r, s));
      return "claimed";
    },
    async takeOverStale(r, s, token, staleSeconds) {
      await tick();
      const c = claims.get(key(r, s));
      if (!c || c.status !== "pending" || now - c.claimedAt <= staleSeconds) return "not_stale";
      const refused = throttle(key(r, s));
      if (refused) return refused;
      claims.set(key(r, s), { token, status: "pending", claimedAt: now });
      record(key(r, s));
      return "taken";
    },
    async release(r, s, token, refundCall) {
      await tick();
      const c = claims.get(key(r, s));
      if (c?.token !== token || c.status !== "pending") return;
      claims.delete(key(r, s));
      // The one row this claim recorded (stamped with its claimedAt) is
      // marked, not removed: it stays in the window.
      if (refundCall && (calls.get(key(r, s)) ?? []).includes(c.claimedAt)) {
        givenBack.set(key(r, s), (givenBack.get(key(r, s)) ?? 0) + 1);
      }
    },
    async generationState(r, s) {
      await tick();
      const c = claims.get(key(r, s));
      return {
        claim: !c ? null : c.status === "done" ? "done" : now - c.claimedAt > CLAIM_STALE_SECONDS ? "stale" : "live",
        hasCalls: (calls.get(key(r, s))?.length ?? 0) > 0,
      };
    },
    async commit(r, s, token, prompts) {
      await tick();
      const c = claims.get(key(r, s));
      if (c?.token !== token || c.status !== "pending") return false;
      if (questions.has(key(r, s))) throw Object.assign(new Error("dup"), { code: "23505" });
      c.status = "done";
      questions.set(
        key(r, s),
        prompts.map((prompt, i) => ({ id: `q${++ids}`, position: i + 1, prompt })),
      );
      return true;
    },
  };
  return {
    store,
    claims,
    questions,
    calls,
    // Rows that count toward the lifetime limit.
    counted: (k = `${READING}:${STUDENT}`) => (calls.get(k)?.length ?? 0) - (givenBack.get(k) ?? 0),
    advance: (seconds: number) => {
      now += seconds;
    },
  };
}

// `responded`: whether the model replied before an error (reported the
// way the real writer does, through onModelResponse). A success always
// replied.
function fakeWriter(result: string[] | Error = ["A?", "B?", "C?"], delayMs = 5, responded = false) {
  let calls = 0;
  const write: StudentQuestionWriter = async (_context, hooks) => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (!(result instanceof Error) || responded) hooks.onModelResponse();
    if (result instanceof Error) throw result;
    return result;
  };
  return { write, calls: () => calls };
}

// A failure that counts: the model answered, but not usably.
const unusable = () => new QuestionWriterError("failed", "invalid output: no submit_questions tool call");

let tokens = 0;
const newToken = () => `t${++tokens}`;

describe("getOrCreateStudentQuestionsWith", () => {
  it("writes once, then returns the cached set without calling the model", async () => {
    const { store } = fakeStore();
    const writer = fakeWriter();
    const first = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(first.status, "ready");
    assert.deepEqual(
      first.status === "ready" && first.questions.map((q) => [q.position, q.prompt]),
      [[1, "A?"], [2, "B?"], [3, "C?"]],
    );
    const second = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.deepEqual(second, first);
    assert.equal(writer.calls(), 1);
  });

  it("calls the model once for 20 concurrent first opens", async () => {
    const { store, questions } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 20);
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken }),
      ),
    );
    assert.equal(writer.calls(), 1);
    assert.equal(questions.get(`${READING}:${STUDENT}`)?.length, 3);
    assert.ok(results.every((r) => r.status === "ready" || r.status === "pending"));
    assert.ok(results.some((r) => r.status === "ready"));
    // Once landed, everyone gets the same set.
    const again = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(again.status, "ready");
    assert.equal(writer.calls(), 1);
  });

  it("keeps students separate", async () => {
    const { store } = fakeStore();
    const writer = fakeWriter();
    await Promise.all(
      ["s1", "s2", "s3"].flatMap((s) =>
        [1, 2].map(() => getOrCreateStudentQuestionsWith(READING, s, { store, write: writer.write, newToken })),
      ),
    );
    assert.equal(writer.calls(), 3);
  });

  it("returns not_found without calling the model", async () => {
    const { store } = fakeStore({ published: false });
    const writer = fakeWriter();
    assert.deepEqual(
      await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken }),
      { status: "not_found" },
    );
    assert.equal(writer.calls(), 0);
  });

  it("returns not_allowed for a student outside the class, without claiming", async () => {
    const { store, claims } = fakeStore({ inClass: false });
    const writer = fakeWriter();
    assert.deepEqual(
      await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken }),
      { status: "not_allowed" },
    );
    assert.equal(writer.calls(), 0);
    assert.equal(claims.size, 0);
  });

  it("releases the claim on a model failure, so the next open tries again", async () => {
    const { store, claims } = fakeStore();
    const logged: Record<string, unknown>[] = [];
    const failing = fakeWriter(gatewayErrors.rateLimited());
    const result = await getOrCreateStudentQuestionsWith(READING, STUDENT, {
      store,
      write: failing.write,
      newToken,
      onErrorFields: (f) => logged.push(f),
    });
    assert.deepEqual(result, {
      status: "error",
      kind: "busy",
      message: "Question writing is busy right now. Try again in a minute.",
    });
    assert.equal(claims.size, 0);
    assert.equal(logged[0].status, 429);
    const ok = fakeWriter();
    const retry = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: ok.write, newToken });
    assert.equal(retry.status, "ready");
    assert.equal(ok.calls(), 1);
  });

  it("leaves a fresh pending claim alone and returns pending", async () => {
    const { store, claims } = fakeStore();
    claims.set(`${READING}:${STUDENT}`, { token: "other", status: "pending", claimedAt: 0 });
    const writer = fakeWriter();
    const result = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(result.status, "pending");
    assert.equal(writer.calls(), 0);
  });

  it("takes over a stale claim, and the old holder can't save", async () => {
    const { store, claims, advance, questions } = fakeStore();
    claims.set(`${READING}:${STUDENT}`, { token: "dead", status: "pending", claimedAt: 0 });
    advance(CLAIM_STALE_SECONDS + 1);
    const writer = fakeWriter();
    const result = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(result.status, "ready");
    assert.equal(writer.calls(), 1);
    assert.equal(await store.commit(READING, STUDENT, "dead", ["X?", "Y?", "Z?"]), false);
    assert.deepEqual(questions.get(`${READING}:${STUDENT}`)?.map((q) => q.prompt), ["A?", "B?", "C?"]);
  });

  it("returns pending when a claim seen at insert time was released before the recheck", async () => {
    const { store, claims } = fakeStore();
    // The claim insert hit another request's pending claim, which that
    // request released before the claim batch read why: no claim is left.
    store.claim = async () => "exists";
    const writer = fakeWriter();
    const result = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(result.status, "pending");
    assert.equal(writer.calls(), 0);
    assert.equal(claims.size, 0);
  });

  it("never regenerates once done, even if the cache read raced", async () => {
    const { store, claims } = fakeStore();
    claims.set(`${READING}:${STUDENT}`, { token: "old", status: "done", claimedAt: 0 });
    const writer = fakeWriter();
    const result = await getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(writer.calls(), 0);
    assert.equal(result.status, "pending");
  });
});

describe("the Try again throttle", () => {
  const open = (store: StudentQuestionStore, write: StudentQuestionWriter, configured?: boolean) =>
    getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write, newToken, configured });

  it("is 3 calls per student per reading per 10 minutes, 6 for all time, with kind copy", () => {
    assert.equal(STUDENT_GENERATION_WINDOW_LIMIT, 3);
    assert.equal(STUDENT_GENERATION_WINDOW_MINUTES, 10);
    assert.equal(STUDENT_GENERATION_CALL_LIMIT, 6);
    assert.equal(
      STUDENT_GENERATION_THROTTLED_MESSAGE,
      "We tried a few times to get your questions ready, so let’s take a short break.",
    );
  });

  it("throttled says when the next call frees up, from the store", async () => {
    const { store } = fakeStore();
    const at = new Date("2026-10-27T14:40:00Z");
    const timed = { ...store, throttledUntil: async () => at };
    const failing = fakeWriter(unusable(), 1);
    for (let i = 0; i < STUDENT_GENERATION_WINDOW_LIMIT; i++) await open(timed, failing.write);
    assert.deepEqual(await open(timed, failing.write), { status: "throttled", retryAt: at });
    const s = throttledUntilStatement("r1", "s1");
    assert.match(s.text, /^select min\(created_at\) \+ make_interval\(mins => \$3::int\) as retry_at\nfrom student_question_calls/);
    // Every call row counts toward the window, given back or not.
    assert.equal(/given_back/.test(s.text), false);
    assert.deepEqual(s.params, ["r1", "s1", STUDENT_GENERATION_WINDOW_MINUTES]);
  });

  it("stops calling the model after the window limit, then allows more after the window", async () => {
    const { store, advance } = fakeStore();
    const failing = fakeWriter(unusable(), 1);
    for (let i = 0; i < STUDENT_GENERATION_WINDOW_LIMIT; i++) {
      assert.equal((await open(store, failing.write)).status, "error");
    }
    assert.deepEqual(await open(store, failing.write), { status: "throttled", retryAt: null });
    assert.equal(failing.calls(), STUDENT_GENERATION_WINDOW_LIMIT);
    advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
    const ok = fakeWriter();
    assert.equal((await open(store, ok.write)).status, "ready");
    assert.equal(ok.calls(), 1);
  });

  it("makes exactly the window limit of calls for a burst of 20 Try agains", async () => {
    const { store, calls } = fakeStore();
    const failing = fakeWriter(unusable(), 3);
    // Each request retries while pending, like the page does, until it
    // gets an answer.
    const tryUntilAnswered = async () => {
      for (;;) {
        const r = await open(store, failing.write);
        if (r.status !== "pending") return r;
        await tick();
      }
    };
    const results = await Promise.all(Array.from({ length: 20 }, tryUntilAnswered));
    assert.equal(failing.calls(), STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(results.filter((r) => r.status === "error").length, STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(results.filter((r) => r.status === "throttled").length, 20 - STUDENT_GENERATION_WINDOW_LIMIT);
  });

  it("stops for good at the lifetime cap, with no model call", async () => {
    const { store, advance } = fakeStore();
    const failing = fakeWriter(unusable(), 1);
    for (let i = 0; i < STUDENT_GENERATION_CALL_LIMIT; i++) {
      if (i > 0 && i % STUDENT_GENERATION_WINDOW_LIMIT === 0) advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
      assert.equal((await open(store, failing.write)).status, "error");
    }
    advance(24 * 60 * 60);
    const ok = fakeWriter();
    assert.deepEqual(await open(store, ok.write), { status: "calls_used_up" });
    assert.equal(ok.calls(), 0);
  });

  it("counts a stale takeover as a call, and refuses it at the throttle", async () => {
    const { store, claims, calls, advance } = fakeStore();
    calls.set(`${READING}:${STUDENT}`, [0, 0, 0]);
    claims.set(`${READING}:${STUDENT}`, { token: "dead", status: "pending", claimedAt: 0 });
    advance(CLAIM_STALE_SECONDS + 1);
    const writer = fakeWriter();
    assert.deepEqual(await open(store, writer.write), { status: "throttled", retryAt: null });
    assert.equal(writer.calls(), 0);
    advance(STUDENT_GENERATION_WINDOW_MINUTES * 60);
    assert.equal((await open(store, writer.write)).status, "ready");
    assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, 4);
  });

  it("doesn't count cached opens or waiting losers", async () => {
    const { store, calls } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 10);
    await Promise.all(Array.from({ length: 10 }, () => open(store, writer.write)));
    for (let i = 0; i < 10; i++) assert.equal((await open(store, writer.write)).status, "ready");
    assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, 1);
  });

  it("without a model key, fails before claiming, so nothing is counted", async () => {
    const { store, calls, claims } = fakeStore();
    const writer = fakeWriter();
    const result = await open(store, writer.write, false);
    assert.equal(result.status, "error");
    assert.equal(result.status === "error" && result.kind, "not_configured");
    assert.equal(writer.calls(), 0);
    assert.equal(calls.size, 0);
    assert.equal(claims.size, 0);
  });
});

describe("which failures count toward the throttle", () => {
  const open = (store: StudentQuestionStore, write: StudentQuestionWriter) =>
    getOrCreateStudentQuestionsWith(READING, STUDENT, { store, write, newToken });
  // Each provider or setup failure where no reply came back, as the
  // gateway and the AI SDK report it.
  const uncounted: [string, Error][] = [
    ["no AI Gateway credentials", new QuestionWriterError("not_configured", "no AI Gateway API key or OIDC token")],
    ["400 bad request", gatewayErrors.badRequest()],
    ["401 invalid key", gatewayErrors.badKey()],
    ["401 as rethrown by generateText", gatewayErrors.wrappedAuthProduction()],
    ["402 out of credits", gatewayErrors.outOfCredits()],
    ["403 no permission", gatewayErrors.forbidden()],
    ["404 unknown model", gatewayErrors.unknownModel()],
    ["429 rate limited", gatewayErrors.rateLimited()],
    ["529 overloaded", gatewayErrors.overloaded()],
    ["500 server error", gatewayErrors.serverError()],
    ["503 unavailable", gatewayErrors.unavailable()],
    ["503 after the SDK's retry", retried(gatewayErrors.unavailable())],
    ["network error", gatewayErrors.network()],
    ["per-request timeout", retried(gatewayErrors.requestTimeout())],
    ["write deadline", Object.assign(new Error("deadline"), { name: "TimeoutError" })],
  ];

  for (const [name, error] of uncounted) {
    it(`${name}: gives the try back for all time, but still fills the window`, async () => {
      const { store, calls, claims, counted, advance } = fakeStore();
      const failing = fakeWriter(error, 1);
      const logged: Record<string, unknown>[] = [];
      const attempt = () =>
        getOrCreateStudentQuestionsWith(READING, STUDENT, {
          store,
          write: failing.write,
          newToken,
          onErrorFields: (f) => logged.push(f),
        });
      // More than the lifetime cap, one full window at a time.
      for (let i = 0; i < STUDENT_GENERATION_CALL_LIMIT + 2; i++) {
        if (i > 0 && i % STUDENT_GENERATION_WINDOW_LIMIT === 0) {
          // The window is full of given-back calls: no model call.
          assert.deepEqual(await attempt(), { status: "throttled", retryAt: null }, `${name} #${i}`);
          advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
        }
        assert.equal((await attempt()).status, "error", `${name} #${i}`);
      }
      assert.equal(failing.calls(), STUDENT_GENERATION_CALL_LIMIT + 2);
      assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, STUDENT_GENERATION_CALL_LIMIT + 2);
      assert.equal(counted(), 0);
      assert.equal(claims.size, 0);
      assert.equal(logged[0].counted, false);
      advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
      const ok = fakeWriter();
      assert.equal((await open(store, ok.write)).status, "ready");
      assert.equal(counted(), 1);
    });
  }

  it("given-back calls throttle a burst to the window limit, and don't count toward the 6", async () => {
    const { store, counted, calls, advance } = fakeStore();
    const failing = fakeWriter(gatewayErrors.unavailable(), 3);
    // Each request retries while pending, like the page does.
    const tryUntilAnswered = async () => {
      for (;;) {
        const r = await open(store, failing.write);
        if (r.status !== "pending") return r;
        await tick();
      }
    };
    const results = await Promise.all(Array.from({ length: 20 }, tryUntilAnswered));
    assert.equal(failing.calls(), STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(results.filter((r) => r.status === "error").length, STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(results.filter((r) => r.status === "throttled").length, 20 - STUDENT_GENERATION_WINDOW_LIMIT);
    assert.equal(counted(), 0);
    // Answered failures after the window still have all 6.
    advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
    const answered = fakeWriter(unusable(), 1);
    for (let i = 0; i < STUDENT_GENERATION_CALL_LIMIT; i++) {
      if (i > 0 && i % STUDENT_GENERATION_WINDOW_LIMIT === 0) advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
      assert.equal((await open(store, answered.write)).status, "error");
    }
    advance(STUDENT_GENERATION_WINDOW_MINUTES * 60 + 1);
    assert.deepEqual(await open(store, answered.write), { status: "calls_used_up" });
    assert.equal(answered.calls(), STUDENT_GENERATION_CALL_LIMIT);
  });

  it("unusable output counts, whether or not the writer reported the reply", async () => {
    for (const responded of [true, false]) {
      const { store, calls } = fakeStore();
      assert.equal((await open(store, fakeWriter(unusable(), 1, responded).write)).status, "error");
      assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, 1);
    }
  });

  it("a provider error after the model already replied once counts", async () => {
    const { store, calls } = fakeStore();
    const failing = fakeWriter(gatewayErrors.serverError(), 1, true);
    assert.equal((await open(store, failing.write)).status, "error");
    assert.equal(calls.get(`${READING}:${STUDENT}`)?.length, 1);
  });

  it("a burst against a provider outage still makes one call at a time", async () => {
    const { store, counted } = fakeStore();
    let inFlight = 0;
    let most = 0;
    const write: StudentQuestionWriter = async () => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 3));
      inFlight--;
      throw gatewayErrors.unavailable();
    };
    await Promise.all(Array.from({ length: 20 }, () => open(store, write)));
    assert.equal(most, 1);
    assert.equal(counted(), 0);
  });

  it("failureCounts: only a reply, or unusable output", () => {
    assert.equal(failureCounts(new Error("x"), true), true);
    assert.equal(failureCounts(unusable(), false), true);
    assert.equal(failureCounts(new Error("x"), false), false);
    assert.equal(failureCounts(new QuestionWriterError("not_configured", "no key"), false), false);
    assert.equal(failureCounts(new QuestionWriterError("timeout", "slow"), false), false);
  });
});

describe("per-reading cap", () => {
  const LIMIT = STUDENT_SETS_PER_READING_LIMIT;
  const students = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `s${from + i}`);
  const open = (store: StudentQuestionStore, write: StudentQuestionWriter, s: string) =>
    getOrCreateStudentQuestionsWith(READING, s, { store, write, newToken });

  it("is 150 sets, with a plain message", () => {
    assert.equal(LIMIT, 150);
    assert.equal(STUDENT_SETS_LIMITED_MESSAGE, "Ask your teacher for help with this one.");
  });

  it("allows sets under the cap and refuses new students at it", async () => {
    const { store, questions } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 1);
    const results = await Promise.all(students(LIMIT + 50).map((s) => open(store, writer.write, s)));
    assert.equal(results.filter((r) => r.status === "ready").length, LIMIT);
    assert.equal(results.filter((r) => r.status === "limit_reached").length, 50);
    assert.equal(writer.calls(), LIMIT);
    assert.equal(questions.size, LIMIT);
  });

  it("still serves a student who already has a set at the cap", async () => {
    const { store } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 1);
    await Promise.all(students(LIMIT).map((s) => open(store, writer.write, s)));
    const again = await open(store, writer.write, "s0");
    assert.equal(again.status, "ready");
    assert.equal(writer.calls(), LIMIT);
  });

  it("lets a stale claim be taken over at the cap", async () => {
    const { store, claims, advance } = fakeStore();
    for (const s of students(LIMIT)) {
      claims.set(`${READING}:${s}`, { token: "dead", status: "pending", claimedAt: 0 });
    }
    advance(CLAIM_STALE_SECONDS + 1);
    const writer = fakeWriter();
    assert.equal((await open(store, writer.write, "s7")).status, "ready");
    assert.equal((await open(store, writer.write, "new")).status, "limit_reached");
    assert.equal(writer.calls(), 1);
  });

  it("frees the slot when a model failure releases the claim", async () => {
    const { store, claims } = fakeStore();
    for (const s of students(LIMIT - 1)) {
      claims.set(`${READING}:${s}`, { token: "x", status: "done", claimedAt: 0 });
    }
    const failing = fakeWriter(new Error("boom"));
    assert.equal((await open(store, failing.write, "last")).status, "error");
    assert.equal(claims.size, LIMIT - 1);
    const ok = fakeWriter();
    assert.equal((await open(store, ok.write, "other")).status, "ready");
    assert.equal((await open(store, ok.write, "last")).status, "limit_reached");
  });

  it("counts per reading", async () => {
    const { store, claims } = fakeStore();
    for (const s of students(LIMIT)) {
      claims.set(`other:${s}`, { token: "x", status: "done", claimedAt: 0 });
    }
    const writer = fakeWriter();
    assert.equal((await open(store, writer.write, "s0")).status, "ready");
  });
});

describe("studentFacingResult", () => {
  it("shows not_allowed exactly like not_found", () => {
    assert.deepEqual(studentFacingResult({ status: "not_allowed" }), { status: "not_found" });
    assert.deepEqual(studentFacingResult({ status: "not_found" }), { status: "not_found" });
  });

  it("passes every other result through unchanged", () => {
    const results: StudentQuestionsResult[] = [
      { status: "ready", questions: [{ id: "q1", position: 1, prompt: "Why?" }] },
      { status: "pending", retryAfterMs: 2_000 },
      { status: "limit_reached" },
      { status: "error", kind: "timeout", message: "m" },
    ];
    for (const r of results) assert.equal(studentFacingResult(r), r);
  });
});

describe("stale claim timeout", () => {
  it("outlasts the write deadline, with margin", () => {
    assert.equal(QUESTION_WRITE_DEADLINE_MS, 110_000);
    assert.ok(CLAIM_STALE_SECONDS * 1000 >= QUESTION_WRITE_DEADLINE_MS + 30_000);
  });
});

describe("student question statements", () => {
  it("only finds published per-student readings, and says if the student is in the class", () => {
    const s = studentContextStatement(READING, STUDENT);
    assert.match(s.text, /s\.id = \$2::uuid and s\.class_id = r\.class_id\s+\) as in_class/);
    assert.match(s.text, /r\.status = 'published' and r\.question_mode = 'per_student'/);
  });

  it("claims under the reading lock, in class, under the cap, insert-if-absent", () => {
    const [lock, insert, , why] = claimStatements(READING, STUDENT, "t", 150);
    assert.equal(lock.text, "select id from readings where id = $1::uuid for no key update");
    assert.match(insert.text, /join students s on s\.class_id = r\.class_id/);
    assert.match(insert.text, /r\.status = 'published' and r\.question_mode = 'per_student'/);
    assert.match(
      insert.text,
      /\(select count\(\*\) from question_generations where reading_id = \$1::uuid\) < coalesce\(\(select to_limit from reading_cap_raises where reading_id = \$1::uuid\), \$4::int\)/,
    );
    assert.match(why.text, /coalesce\(\(select to_limit from reading_cap_raises where reading_id = \$1::uuid\), \$4::int\)::int as cap/);
    assert.match(insert.text, /on conflict do nothing\s+returning claim_token$/);
    assert.deepEqual(insert.params, [READING, STUDENT, "t", 150, 10, 3, 6]);
    assert.match(why.text, /as has_claim/);
    assert.match(why.text, /r\.status = 'published' and r\.question_mode = 'per_student'\s+\) as eligible/);
    assert.match(why.text, /as claims/);
    assert.match(why.text, /as recent_calls/);
    assert.match(why.text, /as all_calls/);
    assert.deepEqual(why.params, [READING, STUDENT, 10, 150]);
  });

  it("claims only under the throttle, and records the call only with its own claim", () => {
    const [, insert, record] = claimStatements(READING, STUDENT, "t", 150);
    assert.match(
      insert.text,
      /from student_question_calls\s+where reading_id = \$1::uuid and student_id = \$2::uuid\s+and created_at > now\(\) - make_interval\(mins => \$5::int\)\) < \$6::int/,
    );
    assert.match(insert.text, /where reading_id = \$1::uuid and student_id = \$2::uuid and not given_back\) < \$7::int/);
    assert.match(record.text, /^insert into student_question_calls \(reading_id, student_id, created_at\)\nselect \$1::uuid, \$2::uuid, claimed_at from question_generations/);
    assert.match(record.text, /claim_token = \$3::uuid and status = 'pending'/);
    assert.deepEqual(record.params, [READING, STUDENT, "t"]);
  });

  it("reads the claim outcome", () => {
    const claimed = [[{ id: READING }], [{ claim_token: "t" }], [{ id: "c" }], [{ has_claim: true, claims: 150 }]];
    assert.equal(claimOutcome(claimed, 150), "claimed");
    assert.equal(claimOutcome([[{}], [], [], [{ has_claim: true, eligible: false, claims: 150 }]], 150), "exists");
    assert.equal(claimOutcome([[{}], [], [], [{ has_claim: false, eligible: true, claims: 150 }]], 150), "limit_reached");
    assert.equal(claimOutcome([[{}], [], [], [{ has_claim: false, eligible: true, claims: 149 }]], 150), "exists");
    assert.equal(claimOutcome([[], [], [], [{ has_claim: false, eligible: false, claims: 0 }]], 150), "refused");
  });

  it("reads the reading's own cap after a raise", () => {
    const row = (claims: number, cap?: number) => [[{}], [], [], [{ has_claim: false, eligible: true, claims, cap }]];
    assert.equal(claimOutcome(row(150, 300), 150), "exists");
    assert.equal(claimOutcome(row(299, 300), 150), "exists");
    assert.equal(claimOutcome(row(300, 300), 150), "limit_reached");
    assert.equal(claimOutcome(row(150, 150), 150), "limit_reached");
    assert.equal(claimOutcome(row(150), 150), "limit_reached");
  });

  it("reads the throttle from the claim outcome, lifetime first", () => {
    const row = (recent: number, all: number) => [[{}], [], [], [{ has_claim: false, eligible: true, claims: 1, recent_calls: recent, all_calls: all }]];
    assert.equal(claimOutcome(row(3, 3), 150), "throttled");
    assert.equal(claimOutcome(row(0, 6), 150), "calls_used_up");
    assert.equal(claimOutcome(row(3, 6), 150), "calls_used_up");
    assert.equal(claimOutcome(row(2, 5), 150), "exists");
  });

  it("refuses a student who doesn't qualify even at the cap", () => {
    assert.equal(claimOutcome([[{}], [], [], [{ has_claim: false, eligible: false, claims: 150 }]], 150), "refused");
    assert.equal(claimOutcome([[{}], [], [], [{ has_claim: false, claims: 150 }]], 150), "refused");
  });

  it("takes over only stale pending claims, under the reading lock and the throttle, recording the call", () => {
    const [lock, s] = takeOverStatements(READING, STUDENT, "t", 150);
    assert.equal(lock.text, "select id from readings where id = $1::uuid for no key update");
    assert.match(s.text, /status = 'pending'/);
    assert.match(s.text, /claimed_at < now\(\) - make_interval\(secs => \$4::int\)/);
    assert.match(s.text, /\(select recent_calls from calls\) < \$6::int/);
    assert.match(s.text, /\(select all_calls from calls\) < \$7::int/);
    assert.match(s.text, /returning claim_token, claimed_at[\s\S]*insert into student_question_calls \(reading_id, student_id, created_at\)\s+select \$1::uuid, \$2::uuid, claimed_at from taken/);
    assert.deepEqual(s.params, [READING, STUDENT, "t", 150, 10, 3, 6]);
  });

  it("reads the takeover outcome", () => {
    const out = (row: Record<string, unknown>) => takeOverOutcome([[{}], [row]]);
    assert.equal(out({ taken: 1, stale: true, recent_calls: 0, all_calls: 0 }), "taken");
    assert.equal(out({ taken: 0, stale: false, recent_calls: 3, all_calls: 6 }), "not_stale");
    assert.equal(out({ taken: 0, stale: true, recent_calls: 3, all_calls: 3 }), "throttled");
    assert.equal(out({ taken: 0, stale: true, recent_calls: 0, all_calls: 6 }), "calls_used_up");
    assert.equal(takeOverOutcome([[], []]), "not_stale");
  });

  it("releases only its own pending claim, and marks only that claim's call row given back when asked", () => {
    const s = releaseStatement(READING, STUDENT, "t", true);
    assert.match(s.text, /claim_token = \$3::uuid and status = 'pending'\s+returning claimed_at/);
    assert.match(s.text, /update student_question_calls set given_back = true\nwhere \$4::boolean and id = \(/);
    assert.equal(/delete from student_question_calls/.test(s.text), false);
    assert.match(s.text, /c\.created_at = released\.claimed_at/);
    assert.match(s.text, /limit 1\s*\)$/);
    assert.deepEqual(s.params, [READING, STUDENT, "t", true]);
    assert.deepEqual(releaseStatement(READING, STUDENT, "t", false).params, [READING, STUDENT, "t", false]);
  });

  it("commits the claim and the set together, on the token", () => {
    const [done, insert] = commitStatements(READING, STUDENT, "t", ["A?", "B?"]);
    assert.match(done.text, /set status = 'done'/);
    assert.match(done.text, /claim_token = \$3::uuid and status = 'pending'/);
    assert.match(insert.text, /claim_token = \$3::uuid and status = 'done'/);
    assert.deepEqual(insert.params.slice(3), [[1, 2], ["A?", "B?"]]);
  });
});

// The two-page flow's background kick (page 1's after(), page 2's poll,
// Try again): ensureStudentQuestionsWith over the same claim.
describe("ensureStudentQuestionsWith (the background kick)", () => {
  const key = `${READING}:${STUDENT}`;

  it("two concurrent kicks for the same student and reading make one generation", async () => {
    const { store, calls } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 10);
    const deps = { store, write: writer.write, newToken };
    // Page 1's after() and page 2's first poll, at the same moment.
    const [kick, poll] = await Promise.all([
      ensureStudentQuestionsWith(READING, STUDENT, deps),
      ensureStudentQuestionsWith(READING, STUDENT, deps),
    ]);
    assert.equal(writer.calls(), 1);
    assert.equal(calls.get(key)?.length, 1, "one model call recorded against the throttle");
    const statuses = [kick.status, poll.status].sort();
    assert.ok(statuses.includes("ready"), statuses.join());
    assert.ok(statuses.every((s) => s === "ready" || s === "pending"), statuses.join());
    // The loser's next poll sees the set.
    const again = await ensureStudentQuestionsWith(READING, STUDENT, deps);
    assert.equal(again.status, "ready");
    assert.equal(writer.calls(), 1);
  });

  it("20 concurrent kicks still make one generation", async () => {
    const { store } = fakeStore();
    const writer = fakeWriter(["A?", "B?", "C?"], 10);
    const deps = { store, write: writer.write, newToken };
    await Promise.all(Array.from({ length: 20 }, () => ensureStudentQuestionsWith(READING, STUDENT, deps)));
    assert.equal(writer.calls(), 1);
  });

  it("a live claim answers pending without calling the model", async () => {
    const { store, claims } = fakeStore();
    claims.set(key, { token: "other", status: "pending", claimedAt: 0 });
    const writer = fakeWriter();
    const result = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.deepEqual(result, { status: "pending", retryAfterMs: 2_000 });
    assert.equal(writer.calls(), 0);
  });

  it("retakes a stale claim (a crashed function's), so a set is never stuck", async () => {
    const { store, claims, advance, questions } = fakeStore();
    claims.set(key, { token: "crashed", status: "pending", claimedAt: 0 });
    advance(CLAIM_STALE_SECONDS + 1);
    const writer = fakeWriter();
    const result = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    assert.equal(result.status, "ready");
    assert.equal(writer.calls(), 1);
    // The crashed holder can't save over it if it ever wakes up.
    assert.equal(await store.commit(READING, STUDENT, "crashed", ["X?", "Y?", "Z?"]), false);
    assert.deepEqual(questions.get(key)?.map((q) => q.prompt), ["A?", "B?", "C?"]);
  });

  it("records a failure: the next kick says failed without calling the model, and Try again writes", async () => {
    const { store, claims, counted } = fakeStore();
    const failing = fakeWriter(unusable());
    const first = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: failing.write, newToken });
    assert.equal(first.status, "error");
    assert.equal(claims.size, 0, "the claim was released");
    assert.equal(counted(), 1);

    // Bouncing between the pages (page 1's kick, page 2's polls) doesn't
    // call the model again, nor use up the student's tries.
    const ok = fakeWriter();
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await ensureStudentQuestionsWith(READING, STUDENT, { store, write: ok.write, newToken }), {
        status: "failed",
      });
    }
    assert.equal(ok.calls(), 0);
    assert.equal(counted(), 1);

    // Try again (retry) writes.
    const retry = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: ok.write, newToken }, { retry: true });
    assert.equal(retry.status, "ready");
    assert.equal(ok.calls(), 1);
  });

  it("a given-back failure (no reply) is still recorded as failed, and not counted toward the lifetime limit", async () => {
    const { store, counted, calls } = fakeStore();
    const failing = fakeWriter(gatewayErrors.rateLimited());
    assert.equal((await ensureStudentQuestionsWith(READING, STUDENT, { store, write: failing.write, newToken })).status, "error");
    assert.equal(calls.get(key)?.length, 1);
    assert.equal(counted(), 0);
    assert.equal((await ensureStudentQuestionsWith(READING, STUDENT, { store, write: failing.write, newToken })).status, "failed");
    assert.equal(failing.calls(), 1);
  });

  it("after the teacher's Let them try again (call rows cleared), the next kick writes on its own", async () => {
    const { store, calls } = fakeStore();
    await ensureStudentQuestionsWith(READING, STUDENT, { store, write: fakeWriter(unusable()).write, newToken });
    calls.delete(key);
    const ok = fakeWriter();
    assert.equal((await ensureStudentQuestionsWith(READING, STUDENT, { store, write: ok.write, newToken })).status, "ready");
    assert.equal(ok.calls(), 1);
  });

  it("Try again goes through the usual throttle", async () => {
    const { store, advance } = fakeStore();
    const failing = fakeWriter(unusable());
    for (let i = 0; i < STUDENT_GENERATION_WINDOW_LIMIT; i++) {
      await ensureStudentQuestionsWith(READING, STUDENT, { store, write: failing.write, newToken }, { retry: true });
      advance(1);
    }
    const result = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: failing.write, newToken }, { retry: true });
    assert.equal(result.status, "throttled");
    assert.equal(failing.calls(), STUDENT_GENERATION_WINDOW_LIMIT);
  });

  it("a saved set is ready with no claim or call", async () => {
    const { store } = fakeStore();
    const writer = fakeWriter();
    await ensureStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken });
    const again = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken }, { retry: true });
    assert.equal(again.status, "ready");
    assert.equal(writer.calls(), 1);
  });

  it("not found, not in class, and not set up never claim", async () => {
    const writer = fakeWriter();
    assert.deepEqual(
      await ensureStudentQuestionsWith(READING, STUDENT, { store: fakeStore({ published: false }).store, write: writer.write, newToken }),
      { status: "not_found" },
    );
    assert.deepEqual(
      await ensureStudentQuestionsWith(READING, STUDENT, { store: fakeStore({ inClass: false }).store, write: writer.write, newToken }),
      { status: "not_allowed" },
    );
    const { store, claims } = fakeStore();
    const off = await ensureStudentQuestionsWith(READING, STUDENT, { store, write: writer.write, newToken, configured: false });
    assert.equal(off.status, "error");
    assert.equal(claims.size, 0);
    assert.equal(writer.calls(), 0);
  });

  it("reads the generation state with the stale window", () => {
    const st = generationStateStatement(READING, STUDENT);
    assert.deepEqual(st.params, [READING, STUDENT, CLAIM_STALE_SECONDS]);
    assert.match(st.text, /from question_generations g where g\.reading_id = \$1::uuid and g\.student_id = \$2::uuid/);
    assert.match(st.text, /claimed_at < now\(\) - make_interval\(secs => \$3::int\) then 'stale'/);
    assert.match(st.text, /from student_question_calls c where c\.reading_id = \$1::uuid and c\.student_id = \$2::uuid/);
    assert.deepEqual(generationStateFromRow({ claim: "live", has_calls: true }), { claim: "live", hasCalls: true });
    assert.deepEqual(generationStateFromRow({ claim: null, has_calls: false }), { claim: null, hasCalls: false });
    assert.deepEqual(generationStateFromRow(undefined), { claim: null, hasCalls: false });
    assert.deepEqual(generationStateFromRow({ claim: "weird" }), { claim: null, hasCalls: false });
  });
});
