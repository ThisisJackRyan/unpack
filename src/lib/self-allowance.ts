// The self-learner reading allowance: how many new readings an account can
// start in a rolling window, and the friendly message when they're out.
// Pure (numbers, dates, SQL text), so tests cover the window edges; the
// statements run through self-readings.ts.
//
// Counting: every self_readings row the account created in the window
// that holds its slot (slot_released_at is null). Self-learners can't
// delete a reading (only the Clerk account delete removes them, and then
// the account is gone too), so live rows are the creation log. If a delete
// is ever added, count from a separate creation log instead, or a delete
// would hand a slot back.
//
// A reading whose question write fails doesn't use a slot: when a write
// was attempted (claimed and counted toward the question limit) and
// failed, the reading's slot is released (slot_released_at set, only
// while it has no questions), so it stops counting. An open that doesn't
// write (not set up, the account's question limit, another tab's claim)
// keeps the slot, so an account at its question limit can't create, open,
// and repeat past the allowance; that reading gets its questions later on
// the slot it kept. So while writes keep failing (a timeout, a 402, a
// provider error), readings are capped by the question limit (30 per 10
// minutes, each failed write counts toward it), not by the 5 slots.
// Its Try again takes the slot back in the claim itself, under the same
// account lock and only while a slot is free (see selfClaimStatements in
// self-questions-core.ts); a reading with questions always holds its slot.
// Why release rather than count only readings with questions: counting
// only finished readings would let a burst of creates (none with questions
// yet) all pass, then all generate, well past 5.
//
// Race safety: the create runs in ONE transaction that first locks the
// account row (FOR UPDATE, the lock the link and question limiters take),
// then inserts only while fewer than the allowance hold a slot in the
// window. Under READ COMMITTED the insert's fresh snapshot, taken after the
// lock wait, sees every reading (and every slot taken back) a previous
// holder committed, so 20 concurrent creates make exactly 5, and creates
// racing Try agains on released readings together never pass 5. A release
// takes no lock: it only ever frees a slot. The create token's check
// (create-token.ts) runs under the same lock, so concurrent creates with
// one token make one reading and use one slot.

import { savedCreateFromRow, type SavedCreate } from "./create-token-match";
import type { GradeLevel } from "./grade-levels";
import type { Statement } from "./link-rate-limit";
import { dateFromRow } from "./local-time";

// The time helpers moved to local-time.ts (shared with every limiter's
// retry time); re-exported for the allowance's callers.
export { formatNextFree, resolveTimeZone } from "./local-time";

// The plan a self-learner is on. Only "free" exists; a paid plan is TBD
// (product). Add it here and in allowanceFor, and have the account's plan
// pick it (selfLearnerPlan); the core needs no other change.
export type SelfLearnerPlan = "free";

// The rolling window: a fixed 168 hours, not "7 calendar days". A calendar
// interval (SQL interval '7 days', or JS setDate(+7) in a local zone) is
// 167 or 169 hours across a daylight-saving change in the session's zone,
// so the app's math, the SQL and the check script would disagree by an
// hour. Every side uses these: the TS math in milliseconds, the SQL as
// make_interval(hours => $n) with the window's hours bound as $n (see
// windowStartSql). Readers are still told "this week" / "7 days".
export const SELF_LEARNER_WINDOW_HOURS = 168;
export const SELF_LEARNER_WINDOW_MS = SELF_LEARNER_WINDOW_HOURS * 60 * 60 * 1000;

export type ReadingAllowance = { readings: number; windowHours: number };

export function allowanceFor(plan: SelfLearnerPlan): ReadingAllowance {
  switch (plan) {
    case "free":
      return { readings: 5, windowHours: SELF_LEARNER_WINDOW_HOURS };
  }
}

// teachers.plan is the teacher plan (free or paid classes); self-learner
// plans aren't designed yet, so every self-learner is on free for now.
export function selfLearnerPlan(): SelfLearnerPlan {
  return "free";
}

const HOUR_MS = 60 * 60 * 1000;

// The SQL for the window's start: now() minus a fixed number of hours,
// bound as $n (the allowance's windowHours, SELF_LEARNER_WINDOW_HOURS).
// Hours, not days: make_interval(days => 7) or interval '7 days' is
// calendar days in the session's time zone, 167 or 169 hours across DST.
export function windowStartSql(n: number): string {
  return `now() - make_interval(hours => $${n}::int)`;
}

// When the reading created at `oldest` leaves the window, freeing a slot:
// exactly windowHours later, whatever the wall clocks do in between.
export function nextFreeAt(oldest: Date, windowHours: number): Date {
  return new Date(oldest.getTime() + windowHours * HOUR_MS);
}

// Whether a creation still counts at `now`: strictly inside the window,
// the same test as the SQL (created_at > now() - window). Exactly
// windowHours old no longer counts.
export function countsAt(createdAt: Date, now: Date, windowHours: number): boolean {
  return createdAt.getTime() > now.getTime() - windowHours * HOUR_MS;
}

export type AllowanceState = {
  used: number;
  remaining: number;
  // Set when none are left: when the oldest one in the window expires.
  nextFreeAt: Date | null;
};

export function allowanceState(used: number, oldest: Date | null, allowance: ReadingAllowance): AllowanceState {
  const remaining = Math.max(0, allowance.readings - used);
  return {
    used,
    remaining,
    nextFreeAt: remaining === 0 && oldest ? nextFreeAt(oldest, allowance.windowHours) : null,
  };
}

// The same, from a list of creation times (for tests and the check
// script): only those in the window count.
export function allowanceFromCreations(creations: Date[], now: Date, allowance: ReadingAllowance): AllowanceState {
  const inWindow = creations.filter((c) => countsAt(c, now, allowance.windowHours));
  const oldest = inWindow.reduce<Date | null>((min, c) => (!min || c < min ? c : min), null);
  return allowanceState(inWindow.length, oldest, allowance);
}

// "You’ve read 5 this week. Your next one frees up on Friday at 9:00 AM."
export function allowanceLimitMessage(used: number, when: string): string {
  return `You’ve read ${used} this week. Your next one frees up ${when}.`;
}

// "3 of 5 new readings left this week" ("1 of 5 new readings ...").
export function allowanceRemainingLabel(state: AllowanceState, allowance: ReadingAllowance): string {
  return `${state.remaining} of ${allowance.readings} new readings left this week`;
}

export type SelfReadingDraft = {
  title: string;
  bodyText: string;
  sourceUrl: string | null;
  // A linked article cut to the length limit (see trim-article.ts).
  bodyTrimmed: boolean;
  gradeLevel: GradeLevel;
  questionCount: number;
  // The form's create token (create-token.ts), already parsed; null or
  // absent: no token, the create works as it always did.
  createToken?: string | null;
};

// The readings that hold a slot: created in the window ($n: window hours)
// and not released. $1 account.
export function heldSlotsSql(n: number): string {
  return `(select count(*) from self_readings
  where account_id = $1::uuid and slot_released_at is null
    and created_at > ${windowStartSql(n)})`;
}

// The account's slot-holding creations in the window: how many, and the
// oldest. $1 account, $2 window hours.
export function allowanceStatement(accountId: string, allowance: ReadingAllowance): Statement {
  return {
    text: `select count(*)::int as used, min(created_at) as oldest
from self_readings
where account_id = $1::uuid and slot_released_at is null
  and created_at > ${windowStartSql(2)}`,
    params: [accountId, allowance.windowHours],
  };
}

// The create, as ONE READ COMMITTED transaction (see the top of this file):
// 1. Lock the account row.
// 2. Insert the reading only if the account is a self-learner, fewer than
//    the allowance hold a slot in the window (a fresh snapshot after the
//    lock wait, so the count is exact), and no reading of the account
//    already has this create token (create-token.ts). The token check is
//    under the same lock, so a concurrent create with the same token waits
//    here and then sees the first one's reading: it lands on it, with no
//    second row and no second slot. ON CONFLICT DO NOTHING on the partial
//    unique index is the backstop for any insert that didn't take the lock.
// 3. The account's reading with this token, if any (none without a token).
//    A later statement, so a fresh snapshot: it sees a reading committed
//    while this one waited.
// 4. Where things stand now: the window's count and oldest, and the role.
export function createSelfReadingStatements(
  accountId: string,
  draft: SelfReadingDraft,
  allowance: ReadingAllowance,
): Statement[] {
  const createToken = draft.createToken ?? null;
  return [
    { text: "select id from teachers where id = $1::uuid for update", params: [accountId] },
    {
      text: `insert into self_readings (account_id, title, source_url, body_text, grade_level, question_count, body_trimmed, create_token)
select $1::uuid, $2::text, $3::text, $4::text, $5::grade_level, $6::int, $9::boolean, $10::uuid
where exists (select 1 from teachers where id = $1::uuid and role = 'self_learner')
and ${heldSlotsSql(7)} < $8::int
and ($10::uuid is null or not exists (
  select 1 from self_readings where account_id = $1::uuid and create_token = $10::uuid))
on conflict (account_id, create_token) where create_token is not null do nothing
returning id`,
      params: [
        accountId,
        draft.title,
        draft.sourceUrl,
        draft.bodyText,
        draft.gradeLevel,
        draft.questionCount,
        allowance.windowHours,
        allowance.readings,
        draft.bodyTrimmed,
        createToken,
      ],
    },
    selfReadingByTokenStatement(accountId, createToken),
    {
      text: `select w.used, w.oldest, (select role from teachers where id = $1::uuid) as role
from (
  select count(*)::int as used, min(created_at) as oldest
  from self_readings
  where account_id = $1::uuid and slot_released_at is null
    and created_at > ${windowStartSql(2)}
) w`,
      params: [accountId, allowance.windowHours],
    },
  ];
}

// The account's reading with this create token: no rows for another
// account's, or for no token (= null matches nothing). $1 account, $2 token.
// With the fields a retry is compared on (create-token-match.ts): the text
// only for pasted text, never a linked article's.
export function selfReadingByTokenStatement(accountId: string, createToken: string | null): Statement {
  return {
    text: `select id, title, source_url,
  case when source_url is null then body_text end as body_text,
  grade_level, question_count
from self_readings where account_id = $1::uuid and create_token = $2::uuid`,
    params: [accountId, createToken],
  };
}

export type CreateOutcome =
  | { status: "created"; id: string }
  // The create token is already on this reading of the account (a retry
  // after a lost reply, or a double submit): nothing inserted, no slot used.
  // saved: its fields, to tell a retry from an edited one.
  | { status: "existing"; id: string; saved: SavedCreate }
  | { status: "limit_reached"; state: AllowanceState }
  // No such account, or it isn't a self-learner (now).
  | { status: "not_allowed" };

// Where createSelfReadingAction goes after the insert. Always a replace,
// not a push (a server action's redirect pushes by default): Back from
// the new reading then goes to /learn, not to the filled-in /learn/new.
// At the allowance, /learn/new itself shows the calm limit note.
export type CreateRedirect = { path: string; type: "replace" };

export function createOutcomeRedirect(outcome: CreateOutcome): CreateRedirect {
  switch (outcome.status) {
    case "created":
    case "existing":
      return { path: `/learn/r/${outcome.id}`, type: "replace" };
    case "limit_reached":
      return { path: "/learn/new", type: "replace" };
    case "not_allowed":
      // Not a self-learner any more (switched in another tab).
      return { path: "/home", type: "replace" };
  }
}

export function allowanceFromRow(row: Record<string, unknown> | undefined, allowance: ReadingAllowance): AllowanceState {
  return allowanceState(Number(row?.used ?? 0), dateFromRow(row?.oldest), allowance);
}

export function createOutcome(results: Record<string, unknown>[][], allowance: ReadingAllowance): CreateOutcome {
  const inserted = results[1]?.[0];
  if (inserted) return { status: "created", id: String(inserted.id) };
  // Checked before the role and the allowance: a retry at the limit (its
  // first try took the last slot) still lands on its reading.
  const existing = results[2]?.[0];
  if (existing) return { status: "existing", id: String(existing.id), saved: savedCreateFromRow(existing) };
  const row = results[3]?.[0];
  if (row?.role !== "self_learner") return { status: "not_allowed" };
  return { status: "limit_reached", state: allowanceFromRow(row, allowance) };
}
