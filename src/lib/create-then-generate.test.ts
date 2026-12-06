import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  startSelfQuestionsAfterCreate,
  startTeacherSetAfterCreate,
  type TeacherCreated,
  type TeacherSetInput,
  type TeacherSetStartDeps,
} from "./create-then-generate";
import type { ReadingDraft } from "./readings";
import type { SharedStart } from "./shared-generation";
import type { ReadingRef } from "./shared-questions";

const BODY = "Rivers carve canyons over millions of years. ".repeat(6);
const OWNER = { teacherId: "teacher-1", classGrade: "6" as const };

function draft(over: Partial<ReadingDraft> = {}): ReadingDraft {
  return {
    title: "Rivers",
    bodyText: BODY,
    sourceUrl: null,
    bodyTrimmed: false,
    gradeLevel: null,
    questionCount: 4,
    questionMode: "shared",
    createToken: null,
    ...over,
  };
}

// The real deps' shape, counting every claim, schedule and write; scheduled
// tasks are kept so a test can run them (as after() would).
function teacherSpy(start: SharedStart | Error = { status: "claimed", token: "claim-1" }) {
  const spy = {
    claims: [] as ReadingRef[],
    scheduled: [] as (() => Promise<unknown>)[],
    writes: [] as { ref: ReadingRef; token: string; input: TeacherSetInput }[],
    logged: [] as string[],
    configured: true,
  };
  const deps: TeacherSetStartDeps = {
    isConfigured: () => spy.configured,
    claim: async (ref) => {
      spy.claims.push(ref);
      if (start instanceof Error) throw start;
      return start;
    },
    write: async (ref, token, input) => {
      spy.writes.push({ ref, token, input });
    },
    schedule: (task) => {
      spy.scheduled.push(task);
    },
    logClaimFailed: (fields) => spy.logged.push(fields.readingId),
  };
  return { spy, deps };
}

const fresh = (over: Partial<ReadingDraft> = {}): TeacherCreated => ({ readingId: "reading-1", existing: false, draft: draft(over) });
const existing: TeacherCreated = { readingId: "reading-1", existing: true };

describe("startTeacherSetAfterCreate", () => {
  it("a fresh shared Create & generate: one claim, one background write, from the saved draft, no flag", async () => {
    const { spy, deps } = teacherSpy();
    assert.equal(await startTeacherSetAfterCreate("class-1", fresh(), true, OWNER, deps), false);
    assert.deepEqual(spy.claims, [{ classId: "class-1", readingId: "reading-1", teacherId: "teacher-1" }]);
    assert.equal(spy.scheduled.length, 1);
    assert.equal(spy.writes.length, 0, "the write runs in after(), not before answering");
    await spy.scheduled[0]();
    assert.deepEqual(spy.writes, [
      {
        ref: { classId: "class-1", readingId: "reading-1", teacherId: "teacher-1" },
        token: "claim-1",
        // No reading level: the class grade.
        input: { bodyText: BODY, gradeLevel: "6", questionCount: 4 },
      },
    ]);
  });

  it("a retry onto an existing reading with Create & generate: no claim, nothing scheduled, no flag", async () => {
    const { spy, deps } = teacherSpy();
    assert.equal(await startTeacherSetAfterCreate("class-1", existing, true, OWNER, deps), false);
    assert.equal(spy.claims.length, 0);
    assert.equal(spy.scheduled.length, 0);
  });

  it("the retry starts nothing even where a fresh create would fall back to the page's flag", async () => {
    const { spy, deps } = teacherSpy();
    spy.configured = false;
    assert.equal(await startTeacherSetAfterCreate("class-1", existing, true, null, deps), false);
    assert.equal(spy.claims.length + spy.scheduled.length, 0);
  });

  it("Save only, or a per-student reading: nothing to write", async () => {
    for (const [created, asked] of [
      [fresh(), false],
      [fresh({ questionMode: "per_student" }), true],
    ] as const) {
      const { spy, deps } = teacherSpy();
      assert.equal(await startTeacherSetAfterCreate("class-1", created, asked, OWNER, deps), false);
      assert.equal(spy.claims.length + spy.scheduled.length, 0);
    }
  });

  it("not set up, or no owner noted: the page writes it (flag), nothing scheduled", async () => {
    const off = teacherSpy();
    off.spy.configured = false;
    assert.equal(await startTeacherSetAfterCreate("class-1", fresh(), true, OWNER, off.deps), true);
    const noOwner = teacherSpy();
    assert.equal(await startTeacherSetAfterCreate("class-1", fresh(), true, null, noOwner.deps), true);
    for (const { spy } of [off, noOwner]) assert.equal(spy.claims.length + spy.scheduled.length, 0);
  });

  it("the claim: busy, has a set or refused gives the flag; rate limited does not; a throw logs and gives the flag", async () => {
    const cases: [SharedStart | Error, boolean][] = [
      [{ status: "busy" }, true],
      [{ status: "has_set" }, true],
      [{ status: "refused" }, true],
      [{ status: "rate_limited" }, false],
      [new Error("fetch failed"), true],
    ];
    for (const [start, flag] of cases) {
      const { spy, deps } = teacherSpy(start);
      assert.equal(await startTeacherSetAfterCreate("class-1", fresh(), true, OWNER, deps), flag);
      assert.equal(spy.claims.length, 1);
      assert.equal(spy.scheduled.length, 0, "nothing scheduled without the claim");
      assert.deepEqual(spy.logged, start instanceof Error ? ["reading-1"] : []);
    }
  });

  it("a reading level on the draft wins over the class grade", async () => {
    const { spy, deps } = teacherSpy();
    await startTeacherSetAfterCreate("class-1", fresh({ gradeLevel: "9" }), true, OWNER, deps);
    await spy.scheduled[0]();
    assert.equal(spy.writes[0].input.gradeLevel, "9");
  });
});

describe("startSelfQuestionsAfterCreate", () => {
  it("a fresh create schedules one ensureQuestions; a retry (no created marker) schedules none", async () => {
    const scheduled: (() => Promise<unknown>)[] = [];
    const ensured: string[] = [];
    const deps = {
      ensureQuestions: async (accountId: string, readingId: string) => ensured.push(`${accountId}/${readingId}`),
      schedule: (task: () => Promise<unknown>) => void scheduled.push(task),
      logFailed: () => {},
    };
    startSelfQuestionsAfterCreate(undefined, deps);
    assert.equal(scheduled.length, 0);
    startSelfQuestionsAfterCreate({ accountId: "a", readingId: "reading-1" }, deps);
    assert.equal(scheduled.length, 1);
    await scheduled[0]();
    assert.deepEqual(ensured, ["a/reading-1"]);
  });

  it("a failed background start is logged with safe fields and the reading id, never thrown", async () => {
    const scheduled: (() => Promise<unknown>)[] = [];
    const logged: string[] = [];
    startSelfQuestionsAfterCreate(
      { accountId: "a", readingId: "reading-1" },
      {
        ensureQuestions: async () => Promise.reject(new Error("insert failed for reading text: Bees dance")),
        schedule: (task) => void scheduled.push(task),
        logFailed: (fields) => logged.push(JSON.stringify(fields)),
      },
    );
    await scheduled[0]();
    assert.equal(logged.length, 1);
    assert.ok(logged[0].includes('"readingId":"reading-1"'));
    assert.ok(!logged[0].includes("Bees"), "never the error's message");
  });
});
