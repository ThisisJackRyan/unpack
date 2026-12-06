import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { guardCreate, readingSaveFailedState } from "./create-guard";
import {
  startSelfQuestionsAfterCreate,
  startTeacherSetAfterCreate,
  type SelfQuestionsStartDeps,
  type TeacherSetInput,
  type TeacherSetStartDeps,
} from "./create-then-generate";
import {
  CREATE_TOKEN_FIELD,
  createTokenHolder,
  isCreateTokenConflict,
  newCreateToken,
  parseCreateToken,
  READINGS_CREATE_TOKEN_INDEX,
  SELF_READINGS_CREATE_TOKEN_INDEX,
  withCreateToken,
} from "./create-token";
import { alreadyCreatedState, sameCreate, savedCreateFromRow, type SavedCreate } from "./create-token-match";
import { insertOutcome, insertReadingStatements, readingByTokenStatement, type InsertOutcome } from "./reading-insert";
import type { ReadingDraft } from "./readings";
import { allowanceFor, type CreateOutcome, type SelfReadingDraft } from "./self-allowance";
import { createSelfReadingWith, type SelfCreateDeps, type SelfCreateResult } from "./self-reading-create";
import { createTeacherReadingWith, type TeacherCreateDeps, type TeacherCreateResult } from "./teacher-reading-create";
import { normalizeBodyText, readingFormInput, readingFormValues, type ReadingFormInput } from "./validate-reading";
import { CREATE_MAY_BE_SAVED_MESSAGE, CREATE_TOKEN_EDITED_MESSAGE } from "@/components/reading-form-state";
import { SAVE_READING_FAILED_MESSAGE } from "./reading-source";

const ALLOWANCE = allowanceFor("free");
const BODY = "Bees dance to tell each other where the flowers are. ".repeat(6);
const TOKEN = "0f5e7c1a-1111-4222-8333-944455556666";
const OTHER_TOKEN = "7d0c2b9e-2222-4333-8444-a55566667777";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function selfInput(over: Partial<ReadingFormInput> = {}): ReadingFormInput {
  return { source: "text", url: "", title: "Bees", bodyText: BODY, gradeLevel: "5", questionCount: "3", questionMode: null, ...over };
}
function teacherInput(over: Partial<ReadingFormInput> = {}): ReadingFormInput {
  return { ...selfInput(), gradeLevel: "", questionMode: "shared", ...over };
}

// A saved reading as the token lookups return it (create-token-match.ts),
// from the draft the create inserted: the text only for pasted text.
function savedOf(id: string, draft: SelfReadingDraft | ReadingDraft): SavedCreate {
  return {
    id,
    title: draft.title,
    sourceUrl: draft.sourceUrl,
    bodyText: draft.sourceUrl === null ? draft.bodyText : null,
    gradeLevel: draft.gradeLevel,
    questionCount: draft.questionCount,
    ...("questionMode" in draft ? { questionMode: draft.questionMode } : {}),
  };
}

// The reading another create with the same token saved first (the
// backstop tests): the fields of selfInput() / teacherInput().
const SELF_WON: SavedCreate = { id: "reading-won", title: "Bees", sourceUrl: null, bodyText: normalizeBodyText(BODY), gradeLevel: "5", questionCount: 3 };
const TEACHER_WON: SavedCreate = { ...SELF_WON, gradeLevel: null, questionMode: "shared" };

// A unique violation as the Neon driver reports one (code and the index
// name as the constraint).
function uniqueViolation(index: string): Error {
  return Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", constraint: index });
}

// One lock per key, as the create transaction's row lock: whoever holds it
// runs to the end before the next starts.
function locks() {
  const tails = new Map<string, Promise<unknown>>();
  return <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const prev = tails.get(key) ?? Promise.resolve();
    const next = prev.then(work, work);
    tails.set(key, next.catch(() => {}));
    return next;
  };
}

// The self-learner tables as the create sees them, for any number of
// accounts: self_readings rows (each holds a slot), and counters for the
// link fetches and the create transactions. createSelfReading runs as the
// real transaction does: under the account lock, it checks the token,
// then the allowance, then inserts (with a tick between each step, so
// racing creates interleave wherever they can).
function selfDb() {
  const withLock = locks();
  const db = {
    rows: [] as { id: string; accountId: string; draft: SelfReadingDraft }[],
    linkFetches: 0,
    transactions: 0,
    lookups: 0,
    used: (accountId: string) => db.rows.filter((r) => r.accountId === accountId).length,
  };
  const byToken = (accountId: string, token: string | null | undefined) =>
    token ? db.rows.find((r) => r.accountId === accountId && r.draft.createToken === token) : undefined;
  const deps = (accountId: string): SelfCreateDeps => ({
    requireAccount: async () => ({ id: accountId }),
    getAllowance: async (id) => ({ remaining: ALLOWANCE.readings - db.used(id) }),
    findByCreateToken: async (id, token) => {
      db.lookups += 1;
      await tick();
      const row = byToken(id, token);
      return row && savedOf(row.id, row.draft);
    },
    recordLinkFetch: async () => {
      db.linkFetches += 1;
      return true;
    },
    linkLimitedMessage: async () => "limited",
    fetchArticle: async (url) => ({ title: "From the page", text: BODY, url, trimmed: false }),
    createSelfReading: (id, draft) =>
      withLock(id, async (): Promise<CreateOutcome> => {
        db.transactions += 1;
        await tick();
        const existing = byToken(id, draft.createToken);
        if (existing) return { status: "existing", id: existing.id, saved: savedOf(existing.id, existing.draft) };
        await tick();
        if (db.used(id) >= ALLOWANCE.readings) return { status: "limit_reached", state: { used: db.used(id), remaining: 0, nextFreeAt: null } };
        const row = { id: `reading-${db.rows.length + 1}`, accountId: id, draft };
        db.rows.push(row);
        return { status: "created", id: row.id };
      }),
    log: () => {},
    logStripFallback: () => {},
  });
  return { db, deps };
}

function runSelf(input: ReadingFormInput, deps: SelfCreateDeps): Promise<SelfCreateResult> {
  // As the action: the failed state knows whether a token was sent.
  return guardCreate((preWrite) => createSelfReadingWith(input, preWrite, deps), () => ({ state: readingSaveFailedState(readingFormValues(input), parseCreateToken(input.createToken)) }), {
    rethrow: () => {},
    onError: () => {},
    deadlineMs: 1_000,
  });
}

// What the self-learner flow puts back in the form: the values as sent
// (validateSoloReadingForm fills the unused question mode with "shared").
const selfValues = (input: ReadingFormInput) => ({ ...readingFormValues(input), questionMode: "shared" });

const opened = (id: string): SelfCreateResult => ({ redirect: { path: `/learn/r/${id}`, type: "replace" } });
// The redirect alone, without the created marker (checked on its own).
const view = (result: SelfCreateResult): SelfCreateResult => ("redirect" in result ? { redirect: result.redirect } : result);

describe("self-learner create with a create token", () => {
  it("a retry with the same token opens the same reading and uses no second slot", async () => {
    const { db, deps } = selfDb();
    const first = await runSelf(selfInput({ createToken: TOKEN }), deps("a"));
    assert.deepEqual(first, { ...opened("reading-1"), created: { accountId: "a", readingId: "reading-1" } });
    assert.equal(db.used("a"), 1);
    // The reply was lost; the form sends again with the same token.
    const retry = await runSelf(selfInput({ createToken: TOKEN }), deps("a"));
    assert.deepEqual(retry, opened("reading-1"), "opened, not marked created");
    assert.equal(db.rows.length, 1, "no second reading");
    assert.equal(db.used("a"), 1, "no second slot");
    assert.equal(db.transactions, 1, "the retry found it before the create transaction");
  });

  it("a retry by link fetches nothing again", async () => {
    const { db, deps } = selfDb();
    const link = selfInput({ source: "link", url: "https://example.com/bees", bodyText: "", createToken: TOKEN });
    assert.deepEqual(view(await runSelf(link, deps("a"))), opened("reading-1"));
    assert.deepEqual(view(await runSelf(link, deps("a"))), opened("reading-1"));
    assert.equal(db.linkFetches, 1, "one fetch, for the first try only");
  });

  it("a retry whose first try took the last slot opens its reading, not the limit note", async () => {
    const { db, deps } = selfDb();
    for (let i = 0; i < ALLOWANCE.readings - 1; i++) await runSelf(selfInput(), deps("a"));
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), deps("a"))), opened(`reading-${ALLOWANCE.readings}`));
    assert.equal(db.used("a"), ALLOWANCE.readings);
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), deps("a"))), opened(`reading-${ALLOWANCE.readings}`));
    // A new token at the limit is the limit, as before.
    assert.deepEqual(await runSelf(selfInput({ createToken: OTHER_TOKEN }), deps("a")), { redirect: { path: "/learn/new", type: "replace" } });
    assert.equal(db.rows.length, ALLOWANCE.readings);
  });

  it("concurrent creates with the same token make exactly one reading and use one slot", async () => {
    const { db, deps } = selfDb();
    const results = await Promise.all(Array.from({ length: 8 }, () => runSelf(selfInput({ createToken: TOKEN }), deps("a"))));
    for (const result of results) assert.deepEqual(view(result), opened("reading-1"));
    assert.equal(results.filter((r) => "created" in r && r.created).length, 1, "only the one that inserted is marked created");
    assert.equal(db.rows.length, 1);
    assert.equal(db.used("a"), 1);
    // They all passed the early lookup together; the transaction's check
    // under the lock is what kept it to one.
    assert.equal(db.transactions, 8);
  });

  it("different tokens make different readings, each with its slot", async () => {
    const { db, deps } = selfDb();
    const [one, two] = await Promise.all([
      runSelf(selfInput({ createToken: TOKEN }), deps("a")),
      runSelf(selfInput({ createToken: OTHER_TOKEN }), deps("a")),
    ]);
    assert.notDeepEqual(one, two);
    assert.equal(db.rows.length, 2);
    assert.equal(db.used("a"), 2);
  });

  it("no token (an old client, or no JavaScript): every create is a new reading, as before", async () => {
    const { db, deps } = selfDb();
    await runSelf(selfInput(), deps("a"));
    await runSelf(selfInput(), deps("a"));
    assert.equal(db.rows.length, 2);
    assert.equal(db.used("a"), 2);
    assert.equal(db.lookups, 0, "no token lookup");
    assert.deepEqual(db.rows.map((r) => r.draft.createToken), [null, null]);
  });

  it("the token is per account: the same token on two accounts makes two readings", async () => {
    const { db, deps } = selfDb();
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), deps("a"))), opened("reading-1"));
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), deps("b"))), opened("reading-2"));
    assert.equal(db.used("a"), 1);
    assert.equal(db.used("b"), 1);
  });

  it("a malformed token is treated as missing: the create works, without idempotency", async () => {
    for (const bad of ["not-a-uuid", "", "   ", `${TOKEN}x`, "0f5e7c1a11114222833394445555666", 42, ["x"]]) {
      const { db, deps } = selfDb();
      assert.deepEqual(view(await runSelf(selfInput({ createToken: bad }), deps("a"))), opened("reading-1"));
      assert.deepEqual(view(await runSelf(selfInput({ createToken: bad }), deps("a"))), opened("reading-2"));
      assert.equal(db.lookups, 0);
      assert.deepEqual(db.rows.map((r) => r.draft.createToken), [null, null], "never stored");
    }
  });

  it("an uppercase token is the same token", async () => {
    const { db, deps } = selfDb();
    await runSelf(selfInput({ createToken: TOKEN.toUpperCase() }), deps("a"));
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), deps("a"))), opened("reading-1"));
    assert.equal(db.rows[0].draft.createToken, TOKEN);
  });

  it("the same token with different content creates nothing and says so, with an Open it link", async () => {
    const { db, deps } = selfDb();
    await runSelf(selfInput({ createToken: TOKEN }), deps("a"));
    const edited = selfInput({ createToken: TOKEN, title: "Wasps", bodyText: "Wasps build paper nests from chewed wood fibers. ".repeat(6) });
    assert.deepEqual(await runSelf(edited, deps("a")), { state: alreadyCreatedState(selfValues(edited), "/learn/r/reading-1") });
    assert.equal(db.rows.length, 1);
    assert.equal(db.rows[0].draft.title, "Bees");
  });

  it("the index backstop: a unique violation on the token lands on the reading that won", async () => {
    const { db, deps } = selfDb();
    const d = deps("a");
    // Another create with the token committed between the early lookup
    // and this insert, and the insert hit the index.
    let looked = 0;
    d.findByCreateToken = async () => (looked++ === 0 ? undefined : SELF_WON);
    d.createSelfReading = async () => Promise.reject(uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX));
    const logs: string[] = [];
    d.log = (message) => logs.push(message);
    assert.deepEqual(view(await runSelf(selfInput({ createToken: TOKEN }), d)), opened("reading-won"));
    assert.deepEqual(logs, [], "not a failure");
    assert.equal(db.used("a"), 0);
  });

  it("a unique violation on another index, or with no token, is a failed create as before", async () => {
    const cases: { createToken?: string; error: Error }[] = [
      { createToken: TOKEN, error: uniqueViolation("some_other_unique") },
      { createToken: undefined, error: uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX) },
      // The token's index, but the reading can't be found (deleted since).
      { createToken: TOKEN, error: uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX) },
    ];
    for (const { createToken, error } of cases) {
      const { deps } = selfDb();
      const d = deps("a");
      d.findByCreateToken = async () => undefined;
      d.createSelfReading = async () => Promise.reject(error);
      const result = await runSelf(selfInput({ createToken }), d);
      assert.ok("state" in result);
      assert.equal(result.state.errors?.form, createToken ? CREATE_MAY_BE_SAVED_MESSAGE : SAVE_READING_FAILED_MESSAGE);
    }
  });
});

// The class readings as the teacher's create sees them: rows per class,
// inserted under the class lock after the token check.
function teacherDb() {
  const withLock = locks();
  const db = {
    rows: [] as { id: string; classId: string; draft: ReadingDraft }[],
    linkFetches: 0,
    lookups: 0,
    inClass: (classId: string) => db.rows.filter((r) => r.classId === classId).length,
  };
  const byToken = (classId: string, token: string | null | undefined) =>
    token ? db.rows.find((r) => r.classId === classId && r.draft.createToken === token) : undefined;
  const deps: TeacherCreateDeps = {
    requireTeacher: async () => ({ id: "teacher-1" }),
    ownsClass: async () => true,
    findByCreateToken: async (classId, _teacherId, token) => {
      db.lookups += 1;
      await tick();
      const row = byToken(classId, token);
      return row && savedOf(row.id, row.draft);
    },
    recordLinkFetch: async () => {
      db.linkFetches += 1;
      return true;
    },
    linkLimitedMessage: async () => "limited",
    fetchArticle: async (url) => ({ title: "Page", text: BODY, url, trimmed: false }),
    insertReading: (classId, _teacherId, draft) =>
      withLock(classId, async (): Promise<InsertOutcome> => {
        await tick();
        const existing = byToken(classId, draft.createToken);
        if (existing) return { id: existing.id, existing: true, saved: savedOf(existing.id, existing.draft) };
        await tick();
        const row = { id: `reading-${db.rows.length + 1}`, classId, draft };
        db.rows.push(row);
        return { id: row.id, existing: false };
      }),
    log: () => {},
    logStripFallback: () => {},
  };
  return { db, deps };
}

function runTeacher(classId: string, input: ReadingFormInput, deps: TeacherCreateDeps): Promise<TeacherCreateResult> {
  return guardCreate(
    (preWrite) => createTeacherReadingWith(classId, input, preWrite, deps),
    () => ({ state: readingSaveFailedState(readingFormValues(input), parseCreateToken(input.createToken)) }),
    { rethrow: () => {}, onError: () => {}, deadlineMs: 1_000 },
  );
}

describe("teacher create with a create token", () => {
  it("a retry with the same token opens the same reading, with no second one", async () => {
    const { db, deps } = teacherDb();
    assert.deepEqual(await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps), {
      readingId: "reading-1",
      questionMode: "shared",
      existing: false,
      draft: db.rows[0].draft,
    });
    assert.deepEqual(await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps), {
      readingId: "reading-1",
      questionMode: "shared",
      existing: true,
    });
    assert.equal(db.rows.length, 1);
  });

  it("a retry by link fetches nothing again", async () => {
    const { db, deps } = teacherDb();
    const link = teacherInput({ source: "link", url: "https://example.com/river", bodyText: "", createToken: TOKEN });
    await runTeacher("class-1", link, deps);
    await runTeacher("class-1", link, deps);
    assert.equal(db.linkFetches, 1);
    assert.equal(db.rows.length, 1);
  });

  it("concurrent creates with the same token make exactly one reading", async () => {
    const { db, deps } = teacherDb();
    const results = await Promise.all(Array.from({ length: 8 }, () => runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps)));
    for (const result of results) assert.ok("readingId" in result && result.readingId === "reading-1");
    assert.equal(results.filter((r) => "readingId" in r && !r.existing).length, 1, "one of them made it");
    assert.equal(db.rows.length, 1);
  });

  it("different tokens make two readings; no token makes a new one every time", async () => {
    const { db, deps } = teacherDb();
    await Promise.all([
      runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps),
      runTeacher("class-1", teacherInput({ createToken: OTHER_TOKEN }), deps),
    ]);
    assert.equal(db.rows.length, 2);
    await runTeacher("class-1", teacherInput(), deps);
    await runTeacher("class-1", teacherInput(), deps);
    assert.equal(db.rows.length, 4);
    assert.equal(db.lookups, 2, "no lookup without a token");
  });

  it("the token is per class: the same token in two classes makes two readings", async () => {
    const { db, deps } = teacherDb();
    await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps);
    await runTeacher("class-2", teacherInput({ createToken: TOKEN }), deps);
    assert.equal(db.inClass("class-1"), 1);
    assert.equal(db.inClass("class-2"), 1);
  });

  it("a malformed token is treated as missing", async () => {
    const { db, deps } = teacherDb();
    await runTeacher("class-1", teacherInput({ createToken: "nope" }), deps);
    await runTeacher("class-1", teacherInput({ createToken: "nope" }), deps);
    assert.equal(db.rows.length, 2);
    assert.equal(db.lookups, 0);
    assert.deepEqual(db.rows.map((r) => r.draft.createToken), [null, null]);
  });

  it("the reading was deleted: the token goes with it, so a retry creates a new reading", async () => {
    const { db, deps } = teacherDb();
    await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps);
    db.rows.splice(0, 1);
    const again = await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps);
    assert.ok("readingId" in again && !again.existing);
    assert.equal(db.rows.length, 1);
  });

  it("the index backstop: a unique violation on the token lands on the reading that won", async () => {
    const { deps } = teacherDb();
    let looked = 0;
    deps.findByCreateToken = async () => (looked++ === 0 ? undefined : { ...TEACHER_WON, questionMode: "per_student" });
    deps.insertReading = async () => Promise.reject(uniqueViolation(READINGS_CREATE_TOKEN_INDEX));
    assert.deepEqual(await runTeacher("class-1", teacherInput({ createToken: TOKEN, questionMode: "per_student" }), deps), {
      readingId: "reading-won",
      questionMode: "per_student",
      existing: true,
    });
  });
});

// A create, then what its action starts after it (create-then-generate.ts),
// with every claim and after() schedule counted: only a create that
// inserted the reading starts a background question write; a token retry
// (the early lookup, the in-transaction check, or the index backstop)
// starts none.
function backgroundSpy() {
  const spy = {
    claims: 0,
    scheduled: [] as (() => Promise<unknown>)[],
    writes: [] as TeacherSetInput[],
    ensured: [] as string[],
  };
  const teacher: TeacherSetStartDeps = {
    isConfigured: () => true,
    claim: async () => {
      spy.claims += 1;
      return { status: "claimed", token: `claim-${spy.claims}` };
    },
    write: async (_ref, _token, input) => void spy.writes.push(input),
    schedule: (task) => void spy.scheduled.push(task),
    logClaimFailed: () => {},
  };
  const self: SelfQuestionsStartDeps = {
    ensureQuestions: async (_accountId, readingId) => void spy.ensured.push(readingId),
    schedule: (task) => void spy.scheduled.push(task),
    logFailed: () => {},
  };
  return { spy, teacher, self };
}

const OWNER = { teacherId: "teacher-1", classGrade: "5" as const };

// The teacher action's steps after the create: Create & generate.
async function teacherCreateAndGenerate(
  classId: string,
  input: ReadingFormInput,
  deps: TeacherCreateDeps,
  background: TeacherSetStartDeps,
): Promise<{ result: TeacherCreateResult; flag: boolean | null }> {
  const result = await runTeacher(classId, input, deps);
  if ("state" in result) return { result, flag: null };
  return { result, flag: await startTeacherSetAfterCreate(classId, result, true, OWNER, background) };
}

// The self-learner action's steps after the create.
async function selfCreateAndStart(input: ReadingFormInput, deps: SelfCreateDeps, background: SelfQuestionsStartDeps) {
  const result = await runSelf(input, deps);
  if ("redirect" in result) startSelfQuestionsAfterCreate(result.created, background);
  return result;
}

describe("a token retry starts no second background question write", () => {
  it("teacher Create & generate: the fresh create schedules exactly one; a retry (early lookup) schedules zero", async () => {
    const { db, deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    const first = await teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher);
    assert.equal(first.flag, false, "written in the background, so no ?generate=1");
    assert.equal(spy.claims, 1);
    assert.equal(spy.scheduled.length, 1);
    const retry = await teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher);
    assert.ok("readingId" in retry.result && retry.result.existing && retry.result.readingId === "reading-1");
    assert.equal(retry.flag, false, "no ?generate=1 either: the page shows the first write as it is");
    assert.equal(spy.claims, 1, "no claim attempt from the retry");
    assert.equal(spy.scheduled.length, 1, "no second after()");
    assert.equal(db.rows.length, 1);
  });

  it("teacher Create & generate: concurrent creates with one token (the in-transaction check) schedule exactly one", async () => {
    const { db, deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    const runs = await Promise.all(
      Array.from({ length: 6 }, () => teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher)),
    );
    assert.equal(db.lookups, 6, "they all passed the early lookup");
    assert.equal(runs.filter((r) => "readingId" in r.result && r.result.existing).length, 5);
    assert.equal(spy.claims, 1);
    assert.equal(spy.scheduled.length, 1);
  });

  it("teacher Create & generate: the index backstop schedules zero", async () => {
    const { deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    let looked = 0;
    deps.findByCreateToken = async () => (looked++ === 0 ? undefined : TEACHER_WON);
    deps.insertReading = async () => Promise.reject(uniqueViolation(READINGS_CREATE_TOKEN_INDEX));
    const run = await teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher);
    assert.ok("readingId" in run.result && run.result.existing && run.result.readingId === "reading-won");
    assert.equal(run.flag, false);
    assert.equal(spy.claims, 0);
    assert.equal(spy.scheduled.length, 0);
  });

  it("teacher: existing reading plus Create & generate (edited fields) starts no second write; the one write uses the saved text", async () => {
    const { db, deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    // First try: Save only (no background write), reply lost.
    const saved = await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps);
    assert.ok("readingId" in saved && !saved.existing);
    const first = await teacherCreateAndGenerate("class-2", teacherInput({ createToken: OTHER_TOKEN }), deps, teacher);
    assert.equal(spy.scheduled.length, 1);
    // Retry of the class-1 create, now edited and with Create & generate.
    const edited = teacherInput({ createToken: TOKEN, title: "Wasps", bodyText: "Wasps build paper nests from chewed wood fibers. ".repeat(6) });
    const retry = await teacherCreateAndGenerate("class-1", edited, deps, teacher);
    assert.deepEqual(retry.result, {
      state: alreadyCreatedState(readingFormValues(edited), `/teacher/classes/class-1/readings/${saved.readingId}`),
    });
    assert.equal(retry.flag, null, "the action returns the form: no redirect, nothing started");
    assert.equal(spy.claims, 1, "only the class-2 create's claim");
    assert.equal(spy.scheduled.length, 1, "no second background write");
    assert.equal(db.rows.find((r) => r.id === saved.readingId)?.draft.title, "Bees", "the first reading, unchanged");
    // The one scheduled write is the class-2 reading's saved text.
    await spy.scheduled[0]();
    assert.ok("readingId" in first.result);
    assert.deepEqual(spy.writes, [{ bodyText: db.rows.find((r) => r.classId === "class-2")!.draft.bodyText, gradeLevel: "5", questionCount: 3 }]);
  });

  it("self-learner: the fresh create schedules exactly one; a retry (early lookup) schedules zero", async () => {
    const { deps } = selfDb();
    const { spy, self } = backgroundSpy();
    await selfCreateAndStart(selfInput({ createToken: TOKEN }), deps("a"), self);
    assert.equal(spy.scheduled.length, 1);
    const retry = await selfCreateAndStart(selfInput({ createToken: TOKEN }), deps("a"), self);
    assert.deepEqual(retry, opened("reading-1"));
    assert.equal(spy.scheduled.length, 1, "no second after()");
    await spy.scheduled[0]();
    assert.deepEqual(spy.ensured, ["reading-1"]);
  });

  it("self-learner: concurrent creates with one token (the in-transaction check) schedule exactly one", async () => {
    const { db, deps } = selfDb();
    const { spy, self } = backgroundSpy();
    await Promise.all(Array.from({ length: 6 }, () => selfCreateAndStart(selfInput({ createToken: TOKEN }), deps("a"), self)));
    assert.equal(db.transactions, 6, "they all reached the create transaction");
    assert.equal(spy.scheduled.length, 1);
  });

  it("self-learner: the index backstop schedules zero", async () => {
    const { deps } = selfDb();
    const { spy, self } = backgroundSpy();
    const d = deps("a");
    let looked = 0;
    d.findByCreateToken = async () => (looked++ === 0 ? undefined : SELF_WON);
    d.createSelfReading = async () => Promise.reject(uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX));
    assert.deepEqual(await selfCreateAndStart(selfInput({ createToken: TOKEN }), d, self), opened("reading-won"));
    assert.equal(spy.scheduled.length, 0);
  });
});

describe("parseCreateToken", () => {
  it("accepts a UUID (any case, trimmed), stored lowercase", () => {
    assert.equal(parseCreateToken(TOKEN), TOKEN);
    assert.equal(parseCreateToken(` ${TOKEN.toUpperCase()} `), TOKEN);
  });
  it("anything else is no token", () => {
    for (const bad of [null, undefined, "", "abc", `${TOKEN}0`, TOKEN.replace(/-/g, ""), `{${TOKEN}}`, 1, {}, new Blob(["x"])]) {
      assert.equal(parseCreateToken(bad), null, String(bad));
    }
  });
  it("readingFormInput reads the hidden field; readingFormValues never echoes it", () => {
    const form = new FormData();
    form.set(CREATE_TOKEN_FIELD, TOKEN);
    const input = readingFormInput(form);
    assert.equal(input.createToken, TOKEN);
    assert.equal(JSON.stringify(readingFormValues(input)).includes(TOKEN), false);
  });
});

describe("the form's token", () => {
  it("newCreateToken: randomUUID where there is one, else none", () => {
    assert.equal(newCreateToken({ randomUUID: () => TOKEN }), TOKEN);
    assert.equal(newCreateToken({}), null);
    assert.equal(newCreateToken({ randomUUID: () => { throw new Error("insecure context"); } }), null);
    // Node has crypto.randomUUID: a fresh, valid token each time.
    const made = newCreateToken();
    assert.ok(made && parseCreateToken(made) === made);
    assert.notEqual(newCreateToken(), made);
  });

  it("one form keeps one token for every submit; a new form gets a new one", async () => {
    let made = 0;
    const make = () => [TOKEN, OTHER_TOKEN][made++];
    const holder = createTokenHolder(make);
    assert.equal(made, 0, "not made during render");
    const sent: (string | null)[] = [];
    const action = withCreateToken(async (_state: null, formData: FormData) => {
      sent.push(formData.get(CREATE_TOKEN_FIELD) as string | null);
      return null;
    }, holder);
    // A submit, a second click, a retry after a lost reply.
    await Promise.all([action(null, new FormData()), action(null, new FormData())]);
    await action(null, new FormData());
    assert.deepEqual(sent, [TOKEN, TOKEN, TOKEN]);
    assert.equal(made, 1);
    const nextSent: (string | null)[] = [];
    const next = withCreateToken(async (_s: null, formData: FormData) => {
      nextSent.push(formData.get(CREATE_TOKEN_FIELD) as string | null);
      return null;
    }, createTokenHolder(make));
    await next(null, new FormData());
    assert.deepEqual(nextSent, [OTHER_TOKEN]);
  });

  it("no token available: the form data has no token field (the old behavior)", async () => {
    const action = withCreateToken<boolean>(async (_s, formData) => formData.has(CREATE_TOKEN_FIELD), createTokenHolder(() => null));
    assert.equal(await action(true, new FormData()), false);
  });
});

describe("isCreateTokenConflict", () => {
  it("only a unique violation on that index, through the cause chain", () => {
    assert.equal(isCreateTokenConflict(uniqueViolation(READINGS_CREATE_TOKEN_INDEX), READINGS_CREATE_TOKEN_INDEX), true);
    assert.equal(isCreateTokenConflict(new Error("wrapped", { cause: uniqueViolation(READINGS_CREATE_TOKEN_INDEX) }), READINGS_CREATE_TOKEN_INDEX), true);
    assert.equal(isCreateTokenConflict(uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX), READINGS_CREATE_TOKEN_INDEX), false);
    assert.equal(isCreateTokenConflict(new Error("fetch failed"), READINGS_CREATE_TOKEN_INDEX), false);
  });
});

describe("insertReadingStatements (a teacher's new reading)", () => {
  const CLASS = "00000000-0000-4000-8000-0000000000c1";
  const TEACHER = "00000000-0000-4000-8000-0000000000a1";
  const DRAFT: ReadingDraft = {
    title: "The river",
    bodyText: BODY,
    sourceUrl: null,
    bodyTrimmed: false,
    gradeLevel: null,
    questionCount: 3,
    questionMode: "shared",
  };

  it("locks the teacher's class row first", () => {
    const [lock] = insertReadingStatements(CLASS, TEACHER, DRAFT);
    assert.equal(lock.text, "select id from classes where id = $1::uuid and teacher_id = $2::uuid for no key update");
    assert.deepEqual(lock.params, [CLASS, TEACHER]);
  });

  it("inserts a draft only in the teacher's class, only if no reading of the class has the token", () => {
    const [, insert] = insertReadingStatements(CLASS, TEACHER, { ...DRAFT, createToken: TOKEN });
    assert.match(insert.text, /^insert into readings\n  \(class_id, title, source_url, body_text, body_trimmed, grade_level, question_count, question_mode, status, create_token\)/);
    assert.match(insert.text, /where c\.id = \$1::uuid and c\.teacher_id = \$2::uuid/);
    assert.match(insert.text, /and \(\$10::uuid is null or not exists \(\n    select 1 from readings r where r\.class_id = c\.id and r\.create_token = \$10::uuid\)\)/);
    assert.match(insert.text, /on conflict \(class_id, create_token\) where create_token is not null do nothing\nreturning id$/);
    assert.deepEqual(insert.params, [CLASS, TEACHER, "The river", null, BODY, false, null, 3, "shared", TOKEN]);
  });

  it("without a token the token parameter is null", () => {
    const [, insert, lookup] = insertReadingStatements(CLASS, TEACHER, DRAFT);
    assert.equal(insert.params[9], null);
    assert.deepEqual(lookup.params, [CLASS, TEACHER, null]);
  });

  it("then looks the token up in the teacher's class", () => {
    const [, , lookup] = insertReadingStatements(CLASS, TEACHER, { ...DRAFT, createToken: TOKEN });
    assert.deepEqual(lookup, readingByTokenStatement(CLASS, TEACHER, TOKEN));
    assert.match(lookup.text, /where r\.class_id = \$1::uuid and c\.teacher_id = \$2::uuid and r\.create_token = \$3::uuid$/);
    // The fields an edited retry is compared on; the text only for pasted text.
    assert.match(lookup.text, /^select r\.id, r\.title, r\.source_url,\n  case when r\.source_url is null then r\.body_text end as body_text,\n  r\.grade_level, r\.question_count, r\.question_mode\n/);
  });

  it("insertOutcome: created, existing, or not the teacher's class", () => {
    assert.deepEqual(insertOutcome([[{ id: CLASS }], [{ id: "r1" }], [{ id: "r1" }]]), { id: "r1", existing: false });
    const row = { id: "r0", title: "The river", source_url: "https://example.com/r", body_text: null, grade_level: null, question_count: 4, question_mode: "per_student" };
    assert.deepEqual(insertOutcome([[{ id: CLASS }], [], [row]]), {
      id: "r0",
      existing: true,
      saved: { id: "r0", title: "The river", sourceUrl: "https://example.com/r", bodyText: null, gradeLevel: null, questionCount: 4, questionMode: "per_student" },
    });
    assert.equal(insertOutcome([[], [], []]), undefined);
  });
});

// Product decision: the same token with EDITED fields (the form changed
// after a lost reply) creates nothing and says "You already created this
// reading." with an "Open it" link to it, the form's values kept; an
// identical retry still opens the reading (create-token-match.ts).
const WASPS = "Wasps build paper nests from chewed wood fibers. ".repeat(6);

describe("an edited retry (same token, different fields)", () => {
  const selfEdits: [string, Partial<ReadingFormInput>][] = [
    ["title", { title: "Wasps" }],
    ["text", { bodyText: WASPS }],
    ["reading level", { gradeLevel: "7" }],
    ["question count", { questionCount: "5" }],
    ["source (text to link)", { source: "link", url: "https://example.com/bees", bodyText: "" }],
  ];

  it("self-learner, the early lookup: each edited field returns the form with the message and the Open it link; nothing created, no slot, no question write", async () => {
    for (const [name, edit] of selfEdits) {
      const { db, deps } = selfDb();
      const { spy, self } = backgroundSpy();
      await selfCreateAndStart(selfInput({ createToken: TOKEN }), deps("a"), self);
      assert.equal(spy.scheduled.length, 1);
      const edited = selfInput({ createToken: TOKEN, ...edit });
      const result = await selfCreateAndStart(edited, deps("a"), self);
      assert.deepEqual(result, { state: { errors: { form: CREATE_TOKEN_EDITED_MESSAGE }, values: selfValues(edited), openHref: "/learn/r/reading-1" } }, name);
      assert.equal(CREATE_TOKEN_EDITED_MESSAGE, "You already created this reading.");
      assert.equal(db.rows.length, 1, `${name}: no second reading`);
      assert.equal(db.used("a"), 1, `${name}: no second slot`);
      assert.equal(db.transactions, 1, `${name}: no create transaction`);
      assert.equal(db.linkFetches, 0, `${name}: no link fetch`);
      assert.equal(spy.scheduled.length, 1, `${name}: no background question write`);
      // The form keeps the token: the same token again is the same answer.
      assert.deepEqual(await runSelf(edited, deps("a")), result);
    }
  });

  it("self-learner, the in-transaction check: a create that passed the lookup and then met an edited twin under the lock", async () => {
    const { db, deps } = selfDb();
    const { spy, self } = backgroundSpy();
    const [first, second] = await Promise.all([
      selfCreateAndStart(selfInput({ createToken: TOKEN }), deps("a"), self),
      selfCreateAndStart(selfInput({ createToken: TOKEN, title: "Wasps" }), deps("a"), self),
    ]);
    assert.equal(db.lookups, 2, "both passed the early lookup");
    assert.equal(db.transactions, 2, "both reached the create transaction");
    assert.deepEqual(first, { ...opened("reading-1"), created: { accountId: "a", readingId: "reading-1" } });
    assert.deepEqual(second, {
      state: alreadyCreatedState(selfValues(selfInput({ createToken: TOKEN, title: "Wasps" })), "/learn/r/reading-1"),
    });
    assert.equal(db.rows.length, 1);
    assert.equal(db.used("a"), 1, "no second slot");
    assert.equal(spy.scheduled.length, 1, "only the create that inserted starts its questions");
  });

  it("self-learner, the index backstop: an edited create that hit the token's index", async () => {
    const { db, deps } = selfDb();
    const { spy, self } = backgroundSpy();
    const d = deps("a");
    let looked = 0;
    d.findByCreateToken = async () => (looked++ === 0 ? undefined : SELF_WON);
    d.createSelfReading = async () => Promise.reject(uniqueViolation(SELF_READINGS_CREATE_TOKEN_INDEX));
    const edited = selfInput({ createToken: TOKEN, questionCount: "4" });
    assert.deepEqual(await selfCreateAndStart(edited, d, self), {
      state: alreadyCreatedState(selfValues(edited), "/learn/r/reading-won"),
    });
    assert.equal(db.used("a"), 0);
    assert.equal(spy.scheduled.length, 0);
  });

  it("self-learner: an identical retry still opens the reading, whitespace and line endings as the validation normalizes them", async () => {
    const { db, deps } = selfDb();
    await runSelf(selfInput({ createToken: TOKEN }), deps("a"));
    const same = selfInput({ createToken: TOKEN, title: "  Bees ", bodyText: `\r\n${BODY}   \r\n\r\n\r\n` });
    assert.deepEqual(view(await runSelf(same, deps("a"))), opened("reading-1"));
    assert.equal(db.rows.length, 1);
  });

  it("self-learner by link: the submitted link against the saved source URL, never the fetched text; a blank title matches the page's", async () => {
    const { db, deps } = selfDb();
    const link = selfInput({ source: "link", url: "example.com/bees", title: "", bodyText: "", createToken: TOKEN });
    assert.deepEqual(view(await runSelf(link, deps("a"))), opened("reading-1"));
    assert.equal(db.rows[0].draft.title, "From the page");
    // The same link written in full, the text box holding anything: the same create.
    for (const same of [
      { ...link, url: "https://example.com/bees" },
      { ...link, url: " example.com/bees ", bodyText: WASPS },
      { ...link, title: "From the page" },
    ]) {
      assert.deepEqual(view(await runSelf(same, deps("a"))), opened("reading-1"), String(same.url));
    }
    // Another link, or a typed title that isn't the saved one: edited.
    for (const edited of [{ ...link, url: "https://example.com/wasps" }, { ...link, title: "My bees" }]) {
      const result = await runSelf(edited, deps("a"));
      assert.deepEqual(result, { state: alreadyCreatedState(selfValues(edited), "/learn/r/reading-1") });
    }
    assert.equal(db.linkFetches, 1, "only the first create fetched");
    assert.equal(db.rows.length, 1);
  });

  it("teacher, the early lookup: each edited field returns the form with the Open it link to the class reading page; no claim, nothing scheduled", async () => {
    const teacherEdits: [string, Partial<ReadingFormInput>][] = [
      ["title", { title: "Wasps" }],
      ["text", { bodyText: WASPS }],
      ["grade level", { gradeLevel: "7" }],
      ["question count", { questionCount: "5" }],
      ["question mode", { questionMode: "per_student" }],
      ["source", { source: "link", url: "https://example.com/bees", bodyText: "" }],
    ];
    for (const [name, edit] of teacherEdits) {
      const { db, deps } = teacherDb();
      const { spy, teacher } = backgroundSpy();
      await teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher);
      assert.equal(spy.scheduled.length, 1);
      const edited = teacherInput({ createToken: TOKEN, ...edit });
      const run = await teacherCreateAndGenerate("class-1", edited, deps, teacher);
      assert.deepEqual(
        run.result,
        { state: { errors: { form: CREATE_TOKEN_EDITED_MESSAGE }, values: readingFormValues(edited), openHref: "/teacher/classes/class-1/readings/reading-1" } },
        name,
      );
      assert.equal(run.flag, null);
      assert.equal(db.rows.length, 1, `${name}: nothing inserted`);
      assert.equal(db.linkFetches, 0, `${name}: no link fetch`);
      assert.equal(spy.claims, 1, `${name}: no second claim`);
      assert.equal(spy.scheduled.length, 1, `${name}: no second background write`);
    }
  });

  it("teacher, the in-transaction check: concurrent creates with one token, one of them edited", async () => {
    const { db, deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    const edited = teacherInput({ createToken: TOKEN, gradeLevel: "3" });
    const [first, second] = await Promise.all([
      teacherCreateAndGenerate("class-1", teacherInput({ createToken: TOKEN }), deps, teacher),
      teacherCreateAndGenerate("class-1", edited, deps, teacher),
    ]);
    assert.equal(db.lookups, 2, "both passed the early lookup");
    assert.ok("readingId" in first.result && !first.result.existing);
    assert.deepEqual(second.result, { state: alreadyCreatedState(readingFormValues(edited), "/teacher/classes/class-1/readings/reading-1") });
    assert.equal(db.rows.length, 1);
    assert.equal(spy.claims, 1);
    assert.equal(spy.scheduled.length, 1);
  });

  it("teacher, the index backstop: an edited create that hit the token's index", async () => {
    const { db, deps } = teacherDb();
    const { spy, teacher } = backgroundSpy();
    let looked = 0;
    deps.findByCreateToken = async () => (looked++ === 0 ? undefined : TEACHER_WON);
    deps.insertReading = async () => Promise.reject(uniqueViolation(READINGS_CREATE_TOKEN_INDEX));
    const edited = teacherInput({ createToken: TOKEN, questionMode: "per_student" });
    const run = await teacherCreateAndGenerate("class-1", edited, deps, teacher);
    assert.deepEqual(run.result, { state: alreadyCreatedState(readingFormValues(edited), "/teacher/classes/class-1/readings/reading-won") });
    assert.equal(db.rows.length, 0);
    assert.equal(spy.claims, 0);
    assert.equal(spy.scheduled.length, 0);
  });

  it("teacher: an identical retry still opens the reading (the class grade as null, the same mode)", async () => {
    const { db, deps } = teacherDb();
    await runTeacher("class-1", teacherInput({ createToken: TOKEN }), deps);
    assert.deepEqual(await runTeacher("class-1", teacherInput({ createToken: TOKEN, title: " Bees  " }), deps), {
      readingId: "reading-1",
      questionMode: "shared",
      existing: true,
    });
    assert.equal(db.rows.length, 1);
  });
});

describe("sameCreate and savedCreateFromRow", () => {
  const text = { source: "text" as const, title: "Bees", bodyText: "B".repeat(200), gradeLevel: null, questionCount: 3, questionMode: "shared" as const };
  const saved: SavedCreate = { id: "r1", title: "Bees", sourceUrl: null, bodyText: "B".repeat(200), gradeLevel: null, questionCount: 3, questionMode: "shared" };

  it("compares the mode for a teacher only", () => {
    assert.equal(sameCreate(text, saved, true), true);
    assert.equal(sameCreate({ ...text, questionMode: "per_student" }, saved, true), false);
    const selfSaved: SavedCreate = { id: "r1", title: "Bees", sourceUrl: null, bodyText: "B".repeat(200), gradeLevel: null, questionCount: 3 };
    assert.equal(sameCreate({ ...text, questionMode: "per_student" }, selfSaved, false), true);
  });

  it("a saved link never matches pasted text, and the reverse", () => {
    assert.equal(sameCreate(text, { ...saved, sourceUrl: "https://example.com/", bodyText: null }, true), false);
    assert.equal(
      sameCreate({ ...text, source: "link", url: "https://example.com/", title: "" }, saved, true),
      false,
    );
  });

  it("reads a lookup row", () => {
    assert.deepEqual(
      savedCreateFromRow({ id: "r1", title: "Bees", source_url: null, body_text: "x", grade_level: "5", question_count: 3 }),
      { id: "r1", title: "Bees", sourceUrl: null, bodyText: "x", gradeLevel: "5", questionCount: 3 },
    );
  });
});

// Product decision: a failed create that sent a token says "Your reading
// may already be saved. Check your readings before you try again."; with
// no token the old copy stays.
describe("a failed create's copy, with and without a token", () => {
  it("self-learner: the create transaction failed", async () => {
    for (const [createToken, message] of [[TOKEN, CREATE_MAY_BE_SAVED_MESSAGE], [undefined, SAVE_READING_FAILED_MESSAGE]] as const) {
      const { deps } = selfDb();
      const d = deps("a");
      d.createSelfReading = async () => Promise.reject(new Error("connection reset"));
      const input = selfInput({ createToken });
      assert.deepEqual(await runSelf(input, d), { state: { errors: { form: message }, values: selfValues(input) } });
    }
    assert.equal(CREATE_MAY_BE_SAVED_MESSAGE, "Your reading may already be saved. Check your readings before you try again.");
  });

  it("self-learner: a lookup before the first write failed (guardCreate's failed state)", async () => {
    for (const [createToken, message] of [[TOKEN, CREATE_MAY_BE_SAVED_MESSAGE], [undefined, SAVE_READING_FAILED_MESSAGE]] as const) {
      const { deps } = selfDb();
      const d = deps("a");
      d.getAllowance = async () => Promise.reject(new Error("db down"));
      const result = await runSelf(selfInput({ createToken }), d);
      assert.ok("state" in result);
      assert.equal(result.state.errors?.form, message);
    }
  });

  it("self-learner: the link limit couldn't be checked", async () => {
    for (const [createToken, message] of [[TOKEN, CREATE_MAY_BE_SAVED_MESSAGE], [undefined, SAVE_READING_FAILED_MESSAGE]] as const) {
      const { deps } = selfDb();
      const d = deps("a");
      d.recordLinkFetch = async () => Promise.reject(new Error("db down"));
      const result = await runSelf(selfInput({ source: "link", url: "https://example.com/bees", createToken }), d);
      assert.ok("state" in result);
      assert.equal(result.state.errors?.form, message);
    }
  });

  it("teacher: the insert failed, or the class lookup did", async () => {
    for (const [createToken, message] of [[TOKEN, CREATE_MAY_BE_SAVED_MESSAGE], [undefined, SAVE_READING_FAILED_MESSAGE]] as const) {
      const { deps } = teacherDb();
      deps.insertReading = async () => Promise.reject(new Error("connection reset"));
      const input = teacherInput({ createToken });
      assert.deepEqual(await runTeacher("class-1", input, deps), { state: { errors: { form: message }, values: readingFormValues(input) } });
      const lookupFailed = teacherDb().deps;
      lookupFailed.ownsClass = async () => Promise.reject(new Error("db down"));
      const result = await runTeacher("class-1", input, lookupFailed);
      assert.ok("state" in result);
      assert.equal(result.state.errors?.form, message);
    }
  });
});
