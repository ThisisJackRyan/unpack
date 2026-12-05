import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QUESTION_ERROR_MESSAGES } from "./ai/errors";
import { QUESTION_GENERATION_LIMITED_MESSAGE } from "./question-rate-limit";
import {
  CLAIM_STALE_SECONDS,
  runSharedGeneration,
  sharedClaimOutcome,
  sharedClaimStatements,
  sharedGenerationErrorMessage,
  sharedGenerationState,
  sharedRefreshStatement,
  sharedReleaseStatement,
  startSharedGeneration,
  type SharedClaimOutcome,
  type SharedGenerationError,
} from "./shared-generation";

const REF = { classId: "c1", readingId: "r1", teacherId: "t1" };
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

// One shared draft's claim, with the Postgres rules: a claim wins only
// when there is no live claim (and, for a first write, no set); the
// release only clears its own token. Time in seconds.
function fakeReading() {
  const state = {
    token: null as string | null,
    claimedAt: 0,
    error: null as SharedGenerationError | null,
    hasSet: false,
    now: 0,
    records: 0,
    allowed: true,
  };
  let n = 0;
  return {
    state,
    deps: {
      async claim(token: string, requireEmpty: boolean): Promise<SharedClaimOutcome> {
        await tick();
        if (requireEmpty && state.hasSet) return "has_set";
        if (state.token && state.now - state.claimedAt <= CLAIM_STALE_SECONDS) return "busy";
        state.token = token;
        state.claimedAt = state.now;
        state.error = null;
        return "claimed";
      },
      async release(token: string, error: SharedGenerationError | null) {
        await tick();
        if (state.token !== token) return;
        state.token = null;
        state.error = error;
      },
      async record() {
        await tick();
        state.records++;
        return state.allowed;
      },
      newToken: () => `tok${++n}`,
    },
  };
}

describe("startSharedGeneration (the shared set's claim)", () => {
  it("two concurrent starts for the same reading: one claims, the other is busy, counted once", async () => {
    const { state, deps } = fakeReading();
    const [a, b] = await Promise.all([startSharedGeneration(deps), startSharedGeneration(deps)]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, ["busy", "claimed"]);
    assert.equal(state.records, 1, "the question limit counts only the claimed write");
  });

  it("retakes a stale claim (a stopped function's)", async () => {
    const { state, deps } = fakeReading();
    state.token = "crashed";
    assert.equal((await startSharedGeneration(deps)).status, "busy");
    state.now = CLAIM_STALE_SECONDS + 1;
    const retaken = await startSharedGeneration(deps);
    assert.equal(retaken.status, "claimed");
    // The crashed holder's release changes nothing.
    await deps.release("crashed", "failed");
    assert.equal(state.token, retaken.status === "claimed" ? retaken.token : "");
  });

  it("a first write is refused once the set exists; Regenerate all isn't", async () => {
    const { state, deps } = fakeReading();
    state.hasSet = true;
    assert.equal((await startSharedGeneration(deps, true)).status, "has_set");
    assert.equal((await startSharedGeneration(deps, false)).status, "claimed");
  });

  it("at the question limit, releases the claim and records rate_limited", async () => {
    const { state, deps } = fakeReading();
    state.allowed = false;
    assert.deepEqual(await startSharedGeneration(deps), { status: "rate_limited" });
    assert.equal(state.token, null);
    assert.equal(state.error, "rate_limited");
  });

  it("a failed count releases the claim and throws (fail closed)", async () => {
    const { state, deps } = fakeReading();
    await assert.rejects(startSharedGeneration({ ...deps, record: async () => Promise.reject(new Error("db")) }));
    assert.equal(state.token, null);
  });
});

describe("runSharedGeneration (the background write)", () => {
  it("saves, then releases with no error", async () => {
    const { state, deps } = fakeReading();
    const start = await startSharedGeneration(deps);
    assert.equal(start.status, "claimed");
    if (start.status !== "claimed") return;
    let saved: string[] = [];
    const result = await runSharedGeneration(start.token, {
      release: deps.release,
      write: async () => ["A?", "B?"],
      save: async (prompts) => {
        saved = prompts;
        return true;
      },
      errorKind: () => "failed",
    });
    assert.equal(result, "saved");
    assert.deepEqual(saved, ["A?", "B?"]);
    assert.equal(state.token, null);
    assert.equal(state.error, null);
  });

  it("records a failure's kind and never throws", async () => {
    const { state, deps } = fakeReading();
    const start = await startSharedGeneration(deps);
    if (start.status !== "claimed") throw new Error("unclaimed");
    const logged: unknown[] = [];
    const result = await runSharedGeneration(start.token, {
      release: deps.release,
      write: async () => Promise.reject(new Error("529")),
      save: async () => true,
      errorKind: () => "busy",
      onError: (e) => logged.push(e),
    });
    assert.deepEqual(result, { error: "busy" });
    assert.equal(state.token, null);
    assert.equal(state.error, "busy");
    assert.equal(logged.length, 1);
    // The Generate button can claim again.
    assert.equal((await startSharedGeneration(deps)).status, "claimed");
  });

  it("a refused save (the reading changed) is not an error", async () => {
    const { deps } = fakeReading();
    const start = await startSharedGeneration(deps);
    if (start.status !== "claimed") throw new Error("unclaimed");
    const result = await runSharedGeneration(start.token, {
      release: deps.release,
      write: async () => ["A?"],
      save: async () => false,
      errorKind: () => "failed",
    });
    assert.equal(result, "changed");
  });

  it("a release that throws is logged, not thrown", async () => {
    const logged: unknown[] = [];
    const result = await runSharedGeneration("tok", {
      release: async () => Promise.reject(new Error("db")),
      write: async () => ["A?"],
      save: async () => true,
      errorKind: () => "failed",
      onError: (e) => logged.push(e),
    });
    assert.equal(result, "saved");
    assert.equal(logged.length, 1);
  });
});

describe("runSharedGeneration: restarting the claim clock as the background write starts", () => {
  it("refreshes first, then writes, saves and releases", async () => {
    const { state, deps } = fakeReading();
    const start = await startSharedGeneration(deps);
    if (start.status !== "claimed") throw new Error("unclaimed");
    const order: string[] = [];
    state.now = 30; // the page rendered, after() starts
    const result = await runSharedGeneration(start.token, {
      release: deps.release,
      refresh: async (token) => {
        order.push("refresh");
        if (state.token !== token) return false;
        state.claimedAt = state.now;
        return true;
      },
      write: async () => {
        order.push("write");
        return ["A?"];
      },
      save: async () => {
        order.push("save");
        return true;
      },
      errorKind: () => "failed",
    });
    assert.equal(result, "saved");
    assert.deepEqual(order, ["refresh", "write", "save"]);
    assert.equal(state.token, null);
  });

  it("a claim already taken over: no model call, no release", async () => {
    const { state } = fakeReading();
    state.token = "the-new-holder";
    let wrote = false;
    let released = false;
    const result = await runSharedGeneration("old", {
      release: async () => {
        released = true;
      },
      refresh: async (token) => state.token === token,
      write: async () => {
        wrote = true;
        return ["A?"];
      },
      save: async () => true,
      errorKind: () => "failed",
    });
    assert.equal(result, "changed");
    assert.equal(wrote, false);
    assert.equal(released, false);
    assert.equal(state.token, "the-new-holder");
  });

  it("a refresh that throws is logged and the write goes on", async () => {
    const logged: unknown[] = [];
    const result = await runSharedGeneration("tok", {
      release: async () => {},
      refresh: async () => Promise.reject(new Error("db")),
      write: async () => ["A?"],
      save: async () => true,
      errorKind: () => "failed",
      onError: (e) => logged.push(e),
    });
    assert.equal(result, "saved");
    assert.equal(logged.length, 1);
  });

  it("the refresh statement only touches this token's claim", () => {
    const st = sharedRefreshStatement(REF, "tok");
    assert.match(st.text, /set questions_claimed_at = now\(\)/);
    assert.match(st.text, /questions_claim_token = \$4::uuid/);
    assert.match(st.text, /returning id/);
    assert.deepEqual(st.params, ["r1", "c1", "t1", "tok"]);
  });
});

describe("shared claim statements and state", () => {
  it("claims under the draft lock, only without a live claim, and (first write) without a set", () => {
    const statements = sharedClaimStatements(REF, "tok", true);
    assert.match(statements[0].text, /for update of r/);
    assert.match(statements[1].text, /questions_claim_token is null or r\.questions_claimed_at < now\(\) - make_interval\(secs => \$5::int\)/);
    assert.match(statements[1].text, /not \$6::boolean or not exists/);
    assert.match(statements[1].text, /r\.status = 'draft' and r\.question_mode = 'shared'/);
    assert.match(statements[1].text, /questions_error = null/);
    assert.deepEqual(statements[1].params, ["r1", "c1", "t1", "tok", CLAIM_STALE_SECONDS, true]);
  });

  it("reads the claim outcome", () => {
    assert.equal(sharedClaimOutcome([[], [{ id: "r1" }], [{ eligible: true }]]), "claimed");
    assert.equal(sharedClaimOutcome([[], [], [{ eligible: false }]]), "refused");
    assert.equal(sharedClaimOutcome([[], [], [{ eligible: true, has_set: true }]]), "has_set");
    assert.equal(sharedClaimOutcome([[], [], [{ eligible: true, has_set: false }]]), "busy");
  });

  it("releases only its own token, with the error", () => {
    const st = sharedReleaseStatement(REF, "tok", "timeout");
    assert.match(st.text, /questions_claim_token = \$4::uuid/);
    assert.deepEqual(st.params, ["r1", "c1", "t1", "tok", "timeout"]);
  });

  it("says whether a write is running (a live claim) and the last failure", () => {
    const now = new Date("2026-12-05T12:00:00Z");
    const ago = (s: number) => new Date(now.getTime() - s * 1000);
    assert.deepEqual(
      sharedGenerationState({ questionsClaimToken: "t", questionsClaimedAt: ago(5), questionsError: null }, now),
      { writing: true, error: null },
    );
    assert.deepEqual(
      sharedGenerationState({ questionsClaimToken: "t", questionsClaimedAt: ago(CLAIM_STALE_SECONDS + 1), questionsError: null }, now),
      { writing: false, error: null },
    );
    assert.deepEqual(
      sharedGenerationState({ questionsClaimToken: null, questionsClaimedAt: null, questionsError: "rate_limited" }, now),
      { writing: false, error: "rate_limited" },
    );
    assert.deepEqual(
      sharedGenerationState({ questionsClaimToken: null, questionsClaimedAt: null, questionsError: "junk" }, now).error,
      null,
    );
    assert.equal(sharedGenerationErrorMessage("rate_limited"), QUESTION_GENERATION_LIMITED_MESSAGE);
    assert.equal(sharedGenerationErrorMessage("busy"), QUESTION_ERROR_MESSAGES.busy);
  });
});
