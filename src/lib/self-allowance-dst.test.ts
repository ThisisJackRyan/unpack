import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatNextFree } from "./local-time";
import {
  allowanceFor,
  allowanceFromCreations,
  allowanceLimitMessage,
  allowanceStatement,
  countsAt,
  createSelfReadingStatements,
  nextFreeAt,
  SELF_LEARNER_WINDOW_HOURS,
  SELF_LEARNER_WINDOW_MS,
  windowStartSql,
  type SelfReadingDraft,
} from "./self-allowance";
import { selfClaimStatements } from "./self-questions-core";

// The weekly allowance is a fixed 168-hour window, so it frees exactly 168
// hours after the oldest reading even across a daylight-saving change.
// Every instant here is a fixed UTC timestamp and every zone is passed
// explicitly, so nothing depends on the box's TZ.

const HOUR = 60 * 60 * 1000;
const FREE = allowanceFor("free");
const CHICAGO = "America/Chicago";
const ID = "00000000-0000-4000-8000-000000000001";
const READING = "00000000-0000-4000-8000-000000000002";

// Five readings, the oldest at `oldest`, the rest within the next hours.
function fullWeek(oldest: Date): Date[] {
  return [0, 1, 2, 3, 4].map((h) => new Date(oldest.getTime() + h * HOUR));
}

describe("the window constant", () => {
  it("is 168 hours, in hours and milliseconds, and the free plan uses it", () => {
    assert.equal(SELF_LEARNER_WINDOW_HOURS, 168);
    assert.equal(SELF_LEARNER_WINDOW_MS, 168 * 60 * 60 * 1000);
    assert.equal(FREE.windowHours, SELF_LEARNER_WINDOW_HOURS);
  });
});

// The cases: a reading made just before the US change, and one the morning
// before (a Saturday), with when it frees and how that reads on the
// Thursday after (America/Chicago and UTC). The wall-clock time shifts by
// an hour across the change: correct for a fixed 168 hours.
const CASES = [
  {
    name: "spring forward (America/Chicago, 2026-03-08 2:00 AM CST -> 3:00 AM CDT)",
    // Sun 1:59 AM CST, a minute before the clocks jump.
    justBefore: "2026-03-08T07:59:00Z",
    justBeforeFrees: "2026-03-15T07:59:00.000Z",
    // Sun 2:59 AM CDT (a calendar week would be 1:59 AM CDT, 167 hours).
    justBeforeChicago: "on Sunday at 2:59 AM",
    justBeforeUtc: "on Sunday at 7:59 AM UTC",
    // Sat 9:00 AM CST.
    morning: "2026-03-07T15:00:00Z",
    morningFrees: "2026-03-14T15:00:00.000Z",
    // Sat 10:00 AM CDT.
    morningChicago: "on Saturday at 10:00 AM",
    morningUtc: "on Saturday at 3:00 PM UTC",
    // Thu 2026-03-12.
    thursday: "2026-03-12T17:00:00Z",
  },
  {
    name: "fall back (America/Chicago, 2026-11-01 2:00 AM CDT -> 1:00 AM CST)",
    // Sun 1:59 AM CDT (the first 1:59), a minute before the clocks fall back.
    justBefore: "2026-11-01T06:59:00Z",
    justBeforeFrees: "2026-11-08T06:59:00.000Z",
    // Sun 12:59 AM CST (a calendar week would be 1:59 AM CST, 169 hours).
    justBeforeChicago: "on Sunday at 12:59 AM",
    justBeforeUtc: "on Sunday at 6:59 AM UTC",
    // Sat 9:00 AM CDT.
    morning: "2026-10-31T14:00:00Z",
    morningFrees: "2026-11-07T14:00:00.000Z",
    // Sat 8:00 AM CST.
    morningChicago: "on Saturday at 8:00 AM",
    morningUtc: "on Saturday at 2:00 PM UTC",
    // Thu 2026-11-05.
    thursday: "2026-11-05T17:00:00Z",
  },
];

for (const c of CASES) {
  describe(`across ${c.name}`, () => {
    const justBefore = new Date(c.justBefore);
    const morning = new Date(c.morning);
    const thursday = new Date(c.thursday);

    it("a reading just before the change frees exactly 168 hours later", () => {
      const frees = nextFreeAt(justBefore, FREE.windowHours);
      assert.equal(frees.toISOString(), c.justBeforeFrees);
      assert.equal(frees.getTime() - justBefore.getTime(), 168 * HOUR);
    });

    it("counts until exactly 168 hours, not an hour early or late", () => {
      const at168 = new Date(justBefore.getTime() + SELF_LEARNER_WINDOW_MS);
      assert.equal(countsAt(justBefore, new Date(at168.getTime() - 1), FREE.windowHours), true);
      assert.equal(countsAt(justBefore, new Date(at168.getTime() - HOUR), FREE.windowHours), true);
      assert.equal(countsAt(justBefore, at168, FREE.windowHours), false);
    });

    it("a full week blocks until the oldest is 168 hours old, then exactly one frees", () => {
      const creations = fullWeek(justBefore);
      const at168 = new Date(justBefore.getTime() + 168 * HOUR);
      const blocked = allowanceFromCreations(creations, new Date(at168.getTime() - 1), FREE);
      assert.equal(blocked.remaining, 0);
      assert.equal(blocked.nextFreeAt?.toISOString(), c.justBeforeFrees);
      // An hour before 168 (where a 167-hour calendar week would free) it still blocks.
      assert.equal(allowanceFromCreations(creations, new Date(at168.getTime() - HOUR), FREE).remaining, 0);
      const freed = allowanceFromCreations(creations, at168, FREE);
      assert.equal(freed.used, 4);
      assert.equal(freed.remaining, 1);
    });

    it("the 'frees up' copy shows the freeing instant in Chicago and in UTC", () => {
      const state = allowanceFromCreations(fullWeek(justBefore), thursday, FREE);
      assert.ok(state.nextFreeAt);
      assert.equal(formatNextFree(state.nextFreeAt, thursday, CHICAGO), c.justBeforeChicago);
      assert.equal(formatNextFree(state.nextFreeAt, thursday, "UTC", true), c.justBeforeUtc);
      assert.equal(
        allowanceLimitMessage(state.used, formatNextFree(state.nextFreeAt, thursday, CHICAGO)),
        `You’ve read 5 this week. Your next one frees up ${c.justBeforeChicago}.`,
      );
    });

    it("a reading the morning before frees 168 hours later, an hour off on the wall clock", () => {
      const frees = nextFreeAt(morning, FREE.windowHours);
      assert.equal(frees.toISOString(), c.morningFrees);
      assert.equal(formatNextFree(frees, thursday, CHICAGO), c.morningChicago);
      assert.equal(formatNextFree(frees, thursday, "UTC", true), c.morningUtc);
    });
  });
}

describe("'tomorrow' on a 23- or 25-hour day", () => {
  it("spring forward: late Saturday, Sunday is tomorrow and Monday is not", () => {
    // Sat 2026-03-07 11:30 PM CST; 24 hours later is already Monday 12:30 AM CDT.
    const now = new Date("2026-03-08T05:30:00Z");
    assert.equal(formatNextFree(new Date("2026-03-08T17:00:00Z"), now, CHICAGO), "tomorrow at 12:00 PM");
    assert.equal(formatNextFree(new Date("2026-03-09T05:45:00Z"), now, CHICAGO), "on Monday at 12:45 AM");
  });

  it("fall back: just after midnight on the 25-hour Sunday, late Sunday is today and Monday is tomorrow", () => {
    // Sun 2026-11-01 12:30 AM CDT; 24 hours later is still Sunday 11:30 PM CST.
    const now = new Date("2026-11-01T05:30:00Z");
    assert.equal(formatNextFree(new Date("2026-11-02T05:45:00Z"), now, CHICAGO), "today at 11:45 PM");
    assert.equal(formatNextFree(new Date("2026-11-02T06:15:00Z"), now, CHICAGO), "tomorrow at 12:15 AM");
  });
});

// The SQL the app runs counts the same fixed window: a bound parameter of
// SELF_LEARNER_WINDOW_HOURS hours, never calendar days.
describe("the SQL window agrees with the app", () => {
  const DRAFT: SelfReadingDraft = {
    title: "The fox",
    bodyText: "Text ".repeat(50),
    sourceUrl: null,
    bodyTrimmed: false,
    gradeLevel: "5",
    questionCount: 3,
  };

  it("the window start is make_interval(hours => $n)", () => {
    assert.equal(windowStartSql(2), "now() - make_interval(hours => $2::int)");
  });

  // Every statement that counts the window: each `make_interval(hours =>
  // $n::int)` it holds is bound to 168, and none uses days or a literal
  // interval.
  const read = allowanceStatement(ID, FREE);
  // The create's statements: lock, insert, the create-token lookup (no
  // window), then where things stand.
  const [, insert, , after] = createSelfReadingStatements(ID, DRAFT, FREE);
  const [, insertWithToken] = createSelfReadingStatements(
    ID,
    { ...DRAFT, createToken: "00000000-0000-4000-8000-000000000004" },
    FREE,
  );
  const [, claim, , why] = selfClaimStatements(ID, READING, "00000000-0000-4000-8000-000000000003", FREE);
  const statements = { read, insert, insertWithToken, after, claim, why };

  for (const [name, st] of Object.entries(statements)) {
    it(`${name}: every window is a bound ${SELF_LEARNER_WINDOW_HOURS} hours`, () => {
      const slots = [...st.text.matchAll(/now\(\) - make_interval\(hours => \$(\d+)::int\)/g)].map((m) => Number(m[1]));
      assert.ok(slots.length > 0, `${name} counts the window`);
      for (const n of slots) assert.equal(st.params[n - 1], SELF_LEARNER_WINDOW_HOURS);
      assert.doesNotMatch(st.text, /days\s*=>|interval\s*'/);
    });
  }
});
