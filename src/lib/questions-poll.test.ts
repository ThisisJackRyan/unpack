import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { READINGS_HOME_LABEL } from "../components/reread-label";
import { readingsHomePath } from "./reading-routes";
import {
  canRetry,
  capView,
  nextPollStep,
  QUESTIONS_READY_ANNOUNCEMENT,
  SLOW_MESSAGE,
  waitAnnouncement,
  POLL_CAP_MS,
  POLL_FIRST_DELAY_MS,
  POLL_MAX_DELAY_MS,
  pollDelayMs,
  type QuestionsStatus,
} from "./questions-poll";
import { ALLOWANCE_LIMIT_TITLE, selfQuestionsStatus, sharedQuestionsStatus, studentQuestionsStatus } from "./questions-status";
import { SELF_QUESTIONS_LIMITED_MESSAGE } from "./self-questions-core";
import {
  STUDENT_GENERATION_THROTTLED_MESSAGE,
  STUDENT_GENERATION_USED_UP_MESSAGE,
  STUDENT_SETS_LIMITED_MESSAGE,
} from "./student-questions-core";
import { QUESTIONS_ERROR_MESSAGE, QUESTIONS_UNAVAILABLE_MESSAGE, SELF_QUESTIONS_UNAVAILABLE_MESSAGE } from "./student-reading-view";

const clock = { now: new Date("2026-12-05T12:00:00Z"), timeZone: "UTC", utcLabel: false };
const Q = [{ id: "q1", position: 1, prompt: "Why?" }];

describe("the questions page's poll", () => {
  it("backs off from 1.5s to at most 5s between asks", () => {
    assert.equal(pollDelayMs(1), POLL_FIRST_DELAY_MS);
    assert.ok(pollDelayMs(2) > pollDelayMs(1));
    assert.ok(pollDelayMs(3) > pollDelayMs(2));
    assert.equal(pollDelayMs(20), POLL_MAX_DELAY_MS);
    for (let i = 1; i < 30; i++) assert.ok(pollDelayMs(i) <= POLL_MAX_DELAY_MS);
  });

  it("ready: shows the questions (the page refreshes into the form) and stops asking", () => {
    assert.deepEqual(nextPollStep({ kind: "ready" }, 3_000, 1), { view: { kind: "ready" }, nextDelayMs: null });
  });

  it("pending: keeps waiting and asks again with backoff", () => {
    const first = nextPollStep({ kind: "pending" }, 100, 1);
    assert.deepEqual(first, { view: { kind: "waiting" }, nextDelayMs: POLL_FIRST_DELAY_MS });
    const later = nextPollStep({ kind: "pending" }, 20_000, 6);
    assert.equal(later.view.kind, "waiting");
    assert.equal(later.nextDelayMs, pollDelayMs(6));
  });

  it("a failed request counts as pending, under the same cap", () => {
    assert.equal(nextPollStep(null, 1_000, 1).view.kind, "waiting");
    assert.deepEqual(nextPollStep(null, POLL_CAP_MS, 30), { view: { kind: "slow" }, nextDelayMs: null });
  });

  it("caps polling at about a minute, then offers Try again", () => {
    assert.equal(POLL_CAP_MS, 60_000);
    // Never schedules past the cap: the last ask lands on it.
    const near = nextPollStep({ kind: "pending" }, POLL_CAP_MS - 1_000, 15);
    assert.equal(near.nextDelayMs, 1_000);
    const capped = nextPollStep({ kind: "pending" }, POLL_CAP_MS, 16);
    assert.deepEqual(capped, { view: { kind: "slow" }, nextDelayMs: null });
    assert.equal(canRetry(capped.view), true);
    // A whole wait asks a bounded number of times.
    let elapsed = 0;
    let asked = 0;
    for (;;) {
      asked += 1;
      const step = nextPollStep({ kind: "pending" }, elapsed, asked);
      if (step.nextDelayMs === null) break;
      elapsed += step.nextDelayMs;
    }
    assert.ok(asked < 25, `${asked} asks`);
    assert.ok(elapsed >= POLL_CAP_MS);
  });

  it("failed: stops and offers Try again (which re-kicks)", () => {
    const step = nextPollStep({ kind: "failed", message: QUESTIONS_ERROR_MESSAGE }, 2_000, 1);
    assert.deepEqual(step, { view: { kind: "failed", message: QUESTIONS_ERROR_MESSAGE }, nextDelayMs: null });
    assert.equal(canRetry(step.view), true);
  });

  it("limits and unavailable stop; Try again only where it can help", () => {
    const limitRetry: QuestionsStatus = { kind: "limit", message: "x", retry: true };
    const limitNoRetry: QuestionsStatus = { kind: "limit", message: "x", retry: false };
    assert.equal(nextPollStep(limitRetry, 0, 1).nextDelayMs, null);
    assert.equal(canRetry(nextPollStep(limitRetry, 0, 1).view), true);
    assert.equal(canRetry(nextPollStep(limitNoRetry, 0, 1).view), false);
    const off = nextPollStep({ kind: "unavailable", message: "y" }, 0, 1);
    assert.equal(off.nextDelayMs, null);
    assert.equal(canRetry(off.view), false);
    assert.equal(canRetry({ kind: "waiting" }), false);
  });
});

describe("the wait's cap timer, live region, and links", () => {
  it("the cap timer turns a wait still asking into slow, and leaves settled views alone", () => {
    assert.deepEqual(capView({ kind: "waiting" }), { kind: "slow" });
    const failed = { kind: "failed" as const, message: "m" };
    assert.deepEqual(capView(failed), failed);
    assert.deepEqual(capView({ kind: "ready" }), { kind: "ready" });
  });

  it("the cap is a timer from when the wait began, not from when an ask answers", () => {
    const src = readFileSync("src/components/questions-wait.tsx", "utf8");
    // A timer set once per wait, before the first ask, for POLL_CAP_MS.
    assert.match(src, /const cap = setTimeout\(\(\) => \{[\s\S]*?setView\(capView\);[\s\S]*?\}, POLL_CAP_MS\);/);
    assert.ok(src.indexOf("const cap = setTimeout") < src.indexOf("void ask();"));
    // An answer that lands after the cap is judged as at the cap.
    assert.match(src, /capped \? POLL_CAP_MS : Date\.now\(\) - started/);
    // A slow first ask (the write itself, up to 110s) that is still
    // pending when it lands shows the note, never another wait.
    assert.deepEqual(nextPollStep({ kind: "pending" }, POLL_CAP_MS, 1), { view: { kind: "slow" }, nextDelayMs: null });
    // ...and a ready one still refreshes into the form.
    assert.equal(nextPollStep({ kind: "ready" }, POLL_CAP_MS, 1).view.kind, "ready");
  });

  it("the live region says each settled view once; waiting and ready add nothing there", () => {
    assert.equal(waitAnnouncement({ kind: "waiting" }), "");
    assert.equal(waitAnnouncement({ kind: "ready" }), "");
    assert.equal(waitAnnouncement({ kind: "slow" }), SLOW_MESSAGE);
    assert.equal(waitAnnouncement({ kind: "failed", message: "F" }), "F");
    assert.equal(waitAnnouncement({ kind: "limit", message: "L", retry: true }), "L");
    assert.equal(waitAnnouncement({ kind: "unavailable", message: "U" }), "U");
    assert.equal(QUESTIONS_READY_ANNOUNCEMENT, "Your questions are ready.");
  });

  it("the wait keeps one live region, moves focus on Try again, and doesn't double announce", () => {
    const src = readFileSync("src/components/questions-wait.tsx", "utf8");
    assert.match(src, /aria-live="polite"/);
    assert.match(src, /regionRef\.current\?\.focus\(\)/);
    assert.match(src, /tabIndex=\{-1\}/);
    assert.doesNotMatch(src, /role="status"/);
    assert.match(src, /<LimitNotice large announce=\{false\}>/);
  });

  it("both questions pages announce arrival, focus the heading if focus was lost, and link home", () => {
    for (const [file, surface] of [
      ["src/app/c/r/[readingId]/questions/page.tsx", "class"],
      ["src/app/learn/r/[readingId]/questions/page.tsx", "self"],
    ]) {
      const src = readFileSync(file, "utf8");
      assert.match(src, /<QuestionsArrived ready=\{[^}]+\} focusId="questions-heading" \/>/, file);
      assert.match(src, /<h2 id="questions-heading" tabIndex=\{-1\}/, file);
      assert.match(src, new RegExp(`readingsHomePath\\("${surface}"\\)`), file);
      assert.match(src, /\{READINGS_HOME_LABEL\}/, file);
    }
    assert.equal(readingsHomePath("class"), "/c");
    assert.equal(readingsHomePath("self"), "/learn");
    assert.equal(READINGS_HOME_LABEL, "Back to my readings");
  });

  it("the teacher's reading page polls with the same backoff and a timer cap", () => {
    const src = readFileSync("src/components/refresh.tsx", "utf8");
    assert.match(src, /pollDelayMs\(asked\)/);
    assert.match(src, /const cap = setTimeout\(/);
    assert.doesNotMatch(src, /retryAfterMs|maxTries/);
  });
});

describe("questions status from a lookup", () => {
  it("class students: ready, pending, failed, limits, unavailable, not found", () => {
    assert.deepEqual(studentQuestionsStatus({ status: "ready", questions: Q }), { kind: "ready" });
    assert.deepEqual(studentQuestionsStatus({ status: "pending", retryAfterMs: 2_000 }), { kind: "pending" });
    assert.deepEqual(studentQuestionsStatus({ status: "failed" }), { kind: "failed", message: QUESTIONS_ERROR_MESSAGE });
    assert.deepEqual(studentQuestionsStatus({ status: "error", kind: "busy", message: "m" }), {
      kind: "failed",
      message: QUESTIONS_ERROR_MESSAGE,
    });
    assert.deepEqual(studentQuestionsStatus({ status: "error", kind: "not_configured", message: "m" }), {
      kind: "unavailable",
      message: QUESTIONS_UNAVAILABLE_MESSAGE,
    });
    assert.deepEqual(studentQuestionsStatus({ status: "limit_reached" }), {
      kind: "limit",
      message: STUDENT_SETS_LIMITED_MESSAGE,
      retry: false,
    });
    assert.deepEqual(studentQuestionsStatus({ status: "calls_used_up" }), {
      kind: "limit",
      message: STUDENT_GENERATION_USED_UP_MESSAGE,
      retry: true,
    });
    const throttled = studentQuestionsStatus({ status: "throttled", retryAt: null }, clock);
    assert.equal(throttled.kind, "limit");
    assert.ok(throttled.kind === "limit" && throttled.message.startsWith(STUDENT_GENERATION_THROTTLED_MESSAGE));
    // A student outside the class looks exactly like a missing reading.
    assert.deepEqual(studentQuestionsStatus({ status: "not_allowed" }), { kind: "not_found" });
    assert.deepEqual(studentQuestionsStatus({ status: "not_found" }), { kind: "not_found" });
  });

  it("shared sets are ready when published (never empty)", () => {
    assert.deepEqual(sharedQuestionsStatus(3), { kind: "ready" });
    assert.deepEqual(sharedQuestionsStatus(0), { kind: "failed", message: QUESTIONS_ERROR_MESSAGE });
  });

  it("self-learners: their copy, and the allowance note with its time", () => {
    assert.deepEqual(selfQuestionsStatus({ status: "failed" }, clock), { kind: "failed", message: QUESTIONS_ERROR_MESSAGE });
    assert.deepEqual(selfQuestionsStatus({ status: "error", kind: "not_configured" }, clock), {
      kind: "unavailable",
      message: SELF_QUESTIONS_UNAVAILABLE_MESSAGE,
    });
    const limited = selfQuestionsStatus({ status: "rate_limited", retryAt: null }, clock);
    assert.ok(limited.kind === "limit" && limited.retry && limited.message.startsWith(SELF_QUESTIONS_LIMITED_MESSAGE));
    const allowance = selfQuestionsStatus(
      { status: "limit_reached", state: { used: 5, remaining: 0, nextFreeAt: new Date("2026-12-05T15:00:00Z") } },
      clock,
    );
    assert.ok(allowance.kind === "limit" && allowance.retry, JSON.stringify(allowance));
    assert.ok(allowance.kind === "limit" && allowance.message.startsWith(`${ALLOWANCE_LIMIT_TITLE} You’ve read 5 this week.`));
  });

  it("copy has no em dashes", () => {
    for (const file of ["src/lib/questions-poll.ts", "src/lib/questions-status.ts", "src/components/questions-wait.tsx", "src/components/questions-arrived.tsx", "src/components/refresh.tsx", "src/components/reading-passage.tsx", "src/components/reread-label.ts"]) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /—/, file);
    }
  });
});
