import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dateFromRow, formatNextFree, resolveTimeZone, retryAtSentence, withRetryAt, type RetryClock } from "./local-time";
import { allowanceLimitMessage, formatNextFree as allowanceFormatNextFree, resolveTimeZone as allowanceResolveTimeZone } from "./self-allowance";

const NOW = new Date("2026-10-27T14:30:00Z"); // a Tuesday
const utc: RetryClock = { now: NOW, timeZone: "UTC", utcLabel: true };
const ny: RetryClock = { now: NOW, timeZone: "America/New_York", utcLabel: false };

describe("retryAtSentence", () => {
  it("says the clock time today, in the reader's zone", () => {
    const at = new Date("2026-10-27T14:40:00Z");
    assert.equal(retryAtSentence(at, ny), "You can try again at 10:40 AM.");
    assert.equal(retryAtSentence(at, { ...utc, utcLabel: false }), "You can try again at 2:40 PM.");
  });

  it("labels UTC when the zone is the fallback (no or unknown header)", () => {
    const { timeZone, fallback } = resolveTimeZone(null);
    const clock = { now: NOW, timeZone, utcLabel: fallback };
    assert.equal(retryAtSentence(new Date("2026-10-27T14:40:00Z"), clock), "You can try again at 2:40 PM UTC.");
  });

  it("says tomorrow or the weekday when it isn't today", () => {
    assert.equal(retryAtSentence(new Date("2026-10-28T09:00:00Z"), utc), "You can try again tomorrow at 9:00 AM UTC.");
    assert.equal(retryAtSentence(new Date("2026-10-30T09:00:00Z"), utc), "You can try again on Friday at 9:00 AM UTC.");
    // 2026-10-28 02:00 UTC is still Oct 27 in New York.
    assert.equal(retryAtSentence(new Date("2026-10-28T02:00:00Z"), ny), "You can try again at 10:00 PM.");
  });

  it("is relative under a minute, now once passed, and when the time isn't known", () => {
    assert.equal(retryAtSentence(new Date(NOW.getTime() + 30_000), utc), "You can try again in a minute.");
    assert.equal(retryAtSentence(new Date(NOW.getTime() + 60_000), utc), "You can try again at 2:31 PM UTC.");
    assert.equal(retryAtSentence(NOW, utc), "You can try again now.");
    assert.equal(retryAtSentence(new Date(NOW.getTime() - 5_000), utc), "You can try again now.");
    assert.equal(retryAtSentence(null, utc), "Try again in a few minutes.");
    assert.equal(retryAtSentence(new Date("2026-10-27T14:40:00Z"), null), "Try again in a few minutes.");
    assert.equal(retryAtSentence(new Date("nope"), utc), "Try again in a few minutes.");
  });

  it("joins a limiter's message and the sentence, with no em dashes", () => {
    const text = withRetryAt("Paused for a bit.", new Date("2026-10-27T14:40:00Z"), ny);
    assert.equal(text, "Paused for a bit. You can try again at 10:40 AM.");
    assert.equal(text.includes(String.fromCharCode(0x2014)), false);
  });

  it("is the same helper the weekly allowance uses (moved, not copied)", () => {
    assert.equal(allowanceFormatNextFree, formatNextFree);
    assert.equal(allowanceResolveTimeZone, resolveTimeZone);
  });
});

describe("dateFromRow", () => {
  it("reads a Date or a driver string, else null", () => {
    const d = new Date("2026-10-27T14:40:00Z");
    assert.deepEqual(dateFromRow(d), d);
    assert.deepEqual(dateFromRow("2026-10-27T14:40:00Z"), d);
    assert.equal(dateFromRow(null), null);
    assert.equal(dateFromRow(""), null);
    assert.equal(dateFromRow("nope"), null);
    assert.equal(dateFromRow(new Date("nope")), null);
  });
});

describe("formatNextFree a week out", () => {
  // Saturday 2026-12-05, 12:00 PM in Chicago (CST, UTC-6).
  const now = new Date("2026-12-05T18:00:00Z");
  const chicago: RetryClock = { now, timeZone: "America/Chicago", utcLabel: false };

  it("says next Saturday when it frees up on today's weekday 7 days later", () => {
    const at = new Date("2026-12-12T21:00:00Z"); // Saturday 3:00 PM in Chicago
    assert.equal(formatNextFree(at, now, "America/Chicago"), "next Saturday at 3:00 PM");
    assert.equal(retryAtSentence(at, chicago), "You can try again next Saturday at 3:00 PM.");
    assert.equal(
      allowanceLimitMessage(5, formatNextFree(at, now, "America/Chicago")),
      "You’ve read 5 this week. Your next one frees up next Saturday at 3:00 PM.",
    );
    assert.equal(formatNextFree(at, now, "UTC", true), "next Saturday at 9:00 PM UTC");
  });

  it("still says on <weekday> when it is 3 days away", () => {
    assert.equal(formatNextFree(new Date("2026-12-08T21:00:00Z"), now, "America/Chicago"), "on Tuesday at 3:00 PM");
  });

  it("still says on <weekday> 6 days away on a different weekday", () => {
    assert.equal(formatNextFree(new Date("2026-12-11T18:00:00Z"), now, "America/Chicago"), "on Friday at 12:00 PM");
  });

  it("compares weekdays in the reader's zone, not UTC", () => {
    // Saturday 9:00 PM in Chicago, but already Sunday 3:00 AM in UTC.
    const lateSaturday = new Date("2026-12-13T03:00:00Z");
    assert.equal(formatNextFree(lateSaturday, now, "America/Chicago"), "next Saturday at 9:00 PM");
    assert.equal(formatNextFree(lateSaturday, now, "UTC"), "on Sunday at 3:00 AM");
    // Friday 9:00 PM in Chicago, but already Saturday 3:00 AM in UTC.
    const lateFriday = new Date("2026-12-12T03:00:00Z");
    assert.equal(formatNextFree(lateFriday, now, "America/Chicago"), "on Friday at 9:00 PM");
    assert.equal(formatNextFree(lateFriday, now, "UTC"), "next Saturday at 3:00 AM");
  });
});

describe("formatNextFree across a daylight-saving change (tomorrow and next <weekday> together)", () => {
  const CHICAGO = "America/Chicago";

  it("fall back: the same weekday one calendar week later (169 hours) is next <weekday>", () => {
    // Saturday 2026-10-31, 11:30 PM CDT (UTC-5); Chicago falls back Sunday 2026-11-01.
    const now = new Date("2026-11-01T04:30:00Z");
    // Saturday 2026-11-07, 11:45 PM CST (UTC-6): 169h15m later.
    assert.equal(formatNextFree(new Date("2026-11-08T05:45:00Z"), now, CHICAGO), "next Saturday at 11:45 PM");
    // Saturday 2026-11-07, 12:00 AM CST: 6 days 1h30m later, still next Saturday.
    assert.equal(formatNextFree(new Date("2026-11-07T06:00:00Z"), now, CHICAGO), "next Saturday at 12:00 AM");
    // Sunday, the 25-hour day, is tomorrow even 30 minutes out; Monday is on Monday.
    assert.equal(formatNextFree(new Date("2026-11-01T05:00:00Z"), now, CHICAGO), "tomorrow at 12:00 AM");
    assert.equal(formatNextFree(new Date("2026-11-02T05:30:00Z"), now, CHICAGO), "tomorrow at 11:30 PM");
    assert.equal(formatNextFree(new Date("2026-11-02T06:15:00Z"), now, CHICAGO), "on Monday at 12:15 AM");
    // Friday 2026-11-06, 11:00 PM: 6+ days away but a different weekday.
    assert.equal(formatNextFree(new Date("2026-11-07T05:00:00Z"), now, CHICAGO), "on Friday at 11:00 PM");
  });

  it("spring forward: the same weekday one calendar week later (167 hours) is next <weekday>", () => {
    // Saturday 2027-03-13, 11:30 PM CST (UTC-6); Chicago springs forward Sunday 2027-03-14.
    const now = new Date("2027-03-14T05:30:00Z");
    // Saturday 2027-03-20, 12:00 AM CDT (UTC-5): only 5 days 23h30m later,
    // but six calendar days out on today's weekday.
    assert.equal(formatNextFree(new Date("2027-03-20T05:00:00Z"), now, CHICAGO), "next Saturday at 12:00 AM");
    // Saturday 2027-03-20, 11:15 PM CDT: 166h45m later.
    assert.equal(formatNextFree(new Date("2027-03-21T04:15:00Z"), now, CHICAGO), "next Saturday at 11:15 PM");
    // Sunday, the 23-hour day, is tomorrow; Monday 12:15 AM (23h45m later) is not.
    assert.equal(formatNextFree(new Date("2027-03-15T04:30:00Z"), now, CHICAGO), "tomorrow at 11:30 PM");
    assert.equal(formatNextFree(new Date("2027-03-15T05:15:00Z"), now, CHICAGO), "on Monday at 12:15 AM");
    // Friday 2027-03-19, 11:30 PM CDT: a different weekday.
    assert.equal(formatNextFree(new Date("2027-03-20T04:30:00Z"), now, CHICAGO), "on Friday at 11:30 PM");
    // Same instants told in UTC: Sunday 5:30 AM now, next Sunday 5:00 AM is next Sunday.
    assert.equal(formatNextFree(new Date("2027-03-21T05:00:00Z"), now, "UTC"), "next Sunday at 5:00 AM");
    assert.equal(formatNextFree(new Date("2027-03-15T04:30:00Z"), now, "UTC"), "tomorrow at 4:30 AM");
  });
});
