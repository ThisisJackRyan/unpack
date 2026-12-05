// The claim that makes a shared ("Same for everyone") draft's question set
// generate at most once at a time, and the background write that "Create &
// generate" starts. Pure statements and flows over injected dependencies,
// so tests run every case with fakes; the server-only runner is
// shared-generation-db.ts.
//
// Why a claim: "Create & generate" now starts the write right after the
// create action answers (next/server after()), so the teacher lands on the
// reading page while the model writes. The Generate and Regenerate all
// buttons write a set too. Without a claim, a click during the background
// write (or two tabs) would run a second paid generation at once.
//
// The claim lives on the reading row (questions_claim_token and
// questions_claimed_at, migration 0011), like a self-learner's
// (self-questions-core.ts):
//
// 1. Claim, in ONE transaction: lock the reading while it is the teacher's
//    draft (lockDraftStatement), then set this token only while the
//    reading is still a shared draft, has no live claim (none, or one older
//    than CLAIM_STALE_SECONDS: a stopped function's), and, for a first
//    write, still has no set. Exactly one request wins. The same statement
//    clears questions_error, the last background write's failure.
// 2. Count the write against the teacher's question limit (the same
//    recordQuestionGeneration the buttons use, once per claimed write, so
//    a background write never counts twice). Refused: release with
//    "rate_limited".
// 3. The model call, with no transaction open (in after() for the
//    background write).
// 4. Save with the usual writeSetStatements (which checks the reading
//    still matches what was written from), then release the claim. A failure
//    releases it with its kind in questions_error, so the panel can say
//    what happened and the Generate button works again.
//
// The release only clears this token's claim, so a holder that lost its
// claim to a stale takeover changes nothing. Save is guarded by the claim
// token too (writeSetStatements with claimToken), on top of the empty-set
// and fingerprint checks, so a holder that lost its claim saves nothing.
//
// The background write refreshes questions_claimed_at (only while it
// still holds the token) right before its model call: the claim was made
// before the create action answered, so this gives the write the whole
// CLAIM_STALE_SECONDS from when it actually starts.

import { QUESTION_ERROR_MESSAGES, type QuestionErrorKind } from "./ai/errors";
import type { Statement } from "./link-rate-limit";
import { QUESTION_GENERATION_LIMITED_MESSAGE } from "./question-rate-limit";
import { lockDraftStatement, type ReadingRef } from "./shared-questions";
import { CLAIM_STALE_SECONDS } from "./student-questions-core";

export { CLAIM_STALE_SECONDS };

// What the teacher's panel says while another request writes the set.
export const SHARED_WRITING_MESSAGE = "Your questions are still being written. They will show up here in a moment.";

export type SharedGenerationError = QuestionErrorKind | "rate_limited";

export function isSharedGenerationError(value: unknown): value is SharedGenerationError {
  return value === "rate_limited" || (typeof value === "string" && Object.hasOwn(QUESTION_ERROR_MESSAGES, value));
}

// The panel's note for the last background write's failure.
export function sharedGenerationErrorMessage(error: SharedGenerationError): string {
  return error === "rate_limited" ? QUESTION_GENERATION_LIMITED_MESSAGE : QUESTION_ERROR_MESSAGES[error];
}

// "claimed": this token may write. "busy": another live claim holds it.
// "has_set": a first write, but the set is already there. "refused": the
// reading isn't the teacher's shared draft any more.
export type SharedClaimOutcome = "claimed" | "busy" | "has_set" | "refused";

// $1 reading, $2 class, $3 teacher (as shared-questions.ts), $4 token, $5
// stale seconds, $6 whether the set must still be empty.
export function sharedClaimStatements(ref: ReadingRef, token: string, requireEmpty: boolean): Statement[] {
  const params = [ref.readingId, ref.classId, ref.teacherId, token, CLAIM_STALE_SECONDS, requireEmpty];
  return [
    lockDraftStatement(ref),
    {
      text: `update readings r set questions_claim_token = $4::uuid, questions_claimed_at = now(), questions_error = null
from classes c
where c.id = r.class_id and r.id = $1::uuid and r.class_id = $2::uuid and c.teacher_id = $3::uuid
  and r.status = 'draft' and r.question_mode = 'shared'
  and (r.questions_claim_token is null or r.questions_claimed_at < now() - make_interval(secs => $5::int))
  and (not $6::boolean or not exists (
    select 1 from questions q where q.reading_id = $1::uuid and q.student_id is null
  ))
returning r.id`,
      params,
    },
    {
      text: `select
  exists (
    select 1 from readings r join classes c on c.id = r.class_id
    where r.id = $1::uuid and r.class_id = $2::uuid and c.teacher_id = $3::uuid
      and r.status = 'draft' and r.question_mode = 'shared'
  ) as eligible,
  exists (
    select 1 from questions q where q.reading_id = $1::uuid and q.student_id is null
  ) as has_set`,
      params: [ref.readingId, ref.classId, ref.teacherId],
    },
  ];
}

export function sharedClaimOutcome(results: Record<string, unknown>[][]): SharedClaimOutcome {
  if ((results[1]?.length ?? 0) > 0) return "claimed";
  const row = results[2]?.[0];
  if (row?.eligible !== true) return "refused";
  if (row.has_set === true) return "has_set";
  // Eligible and nothing written: either a live claim, or (a first write)
  // the set landed meanwhile; has_set covers the second.
  return "busy";
}

// Clears this token's claim and records why the write ended (null: it
// didn't fail). $4 token, $5 error.
export function sharedReleaseStatement(ref: ReadingRef, token: string, error: SharedGenerationError | null): Statement {
  return {
    text: `update readings set questions_claim_token = null, questions_claimed_at = null, questions_error = $5::text
where id = $1::uuid and class_id = $2::uuid and questions_claim_token = $4::uuid
  and exists (select 1 from classes c where c.id = $2::uuid and c.teacher_id = $3::uuid)`,
    params: [ref.readingId, ref.classId, ref.teacherId, token, error],
  };
}

// Restarts this token's claim clock (the background write, as it starts).
// Applied when it returns a row; none means the claim was taken over.
export function sharedRefreshStatement(ref: ReadingRef, token: string): Statement {
  return {
    text: `update readings set questions_claimed_at = now()
where id = $1::uuid and class_id = $2::uuid and questions_claim_token = $4::uuid
  and exists (select 1 from classes c where c.id = $2::uuid and c.teacher_id = $3::uuid)
returning id`,
    params: [ref.readingId, ref.classId, ref.teacherId, token],
  };
}

// What the reading page needs about the claim: whether a write is running
// now (a live claim), and the last background failure.
export type SharedGenerationState = { writing: boolean; error: SharedGenerationError | null };

export function sharedGenerationState(
  row: { questionsClaimToken: string | null; questionsClaimedAt: Date | null; questionsError: string | null },
  now: Date,
): SharedGenerationState {
  const claimedAt = row.questionsClaimedAt?.getTime();
  const writing =
    row.questionsClaimToken !== null && claimedAt !== undefined && now.getTime() - claimedAt < CLAIM_STALE_SECONDS * 1000;
  return { writing, error: isSharedGenerationError(row.questionsError) ? row.questionsError : null };
}

export type SharedGenerationDeps = {
  claim: (token: string, requireEmpty: boolean) => Promise<SharedClaimOutcome>;
  release: (token: string, error: SharedGenerationError | null) => Promise<void>;
  // The teacher's question limit (recordQuestionGeneration): false when
  // refused. Counted only for a claimed write.
  record: () => Promise<boolean>;
  newToken: () => string;
};

export type SharedStart =
  | { status: "claimed"; token: string }
  | { status: "busy" }
  | { status: "has_set" }
  | { status: "refused" }
  | { status: "rate_limited" };

// Steps 1 and 2: claim and count. Fast (a few statements), so the create
// action runs it before answering and the reading page already shows the
// write as running. A failed count releases the claim (fail closed).
export async function startSharedGeneration(deps: SharedGenerationDeps, requireEmpty = true): Promise<SharedStart> {
  const token = deps.newToken();
  const claim = await deps.claim(token, requireEmpty);
  if (claim !== "claimed") return { status: claim } as SharedStart;
  let allowed: boolean;
  try {
    allowed = await deps.record();
  } catch (error) {
    await deps.release(token, "failed");
    throw error;
  }
  if (!allowed) {
    await deps.release(token, "rate_limited");
    return { status: "rate_limited" };
  }
  return { status: "claimed", token };
}

export type SharedWriteDeps = {
  release: (token: string, error: SharedGenerationError | null) => Promise<void>;
  // sharedRefreshStatement: false when this token no longer holds the
  // claim. Optional; a refresh that throws doesn't stop the write (the
  // save is token-guarded either way).
  refresh?: (token: string) => Promise<boolean>;
  write: () => Promise<string[]>;
  // writeSetStatements: false when refused (the reading changed or was
  // published meanwhile).
  save: (prompts: string[]) => Promise<boolean>;
  errorKind: (error: unknown) => QuestionErrorKind;
  // Safe fields only.
  onError?: (error: unknown) => void;
};

export type SharedWriteResult = "saved" | "changed" | { error: QuestionErrorKind };

// Steps 3 and 4, for a token startSharedGeneration claimed. Never throws:
// it runs in after(), where nobody would hear about it.
export async function runSharedGeneration(token: string, deps: SharedWriteDeps): Promise<SharedWriteResult> {
  if (deps.refresh) {
    let held = true;
    try {
      held = await deps.refresh(token);
    } catch (error) {
      deps.onError?.(error);
    }
    // Taken over (a stale claim): another write owns the set now, so no
    // model call and nothing to release.
    if (!held) return "changed";
  }
  let result: SharedWriteResult;
  try {
    const prompts = await deps.write();
    result = (await deps.save(prompts)) ? "saved" : "changed";
  } catch (error) {
    deps.onError?.(error);
    result = { error: deps.errorKind(error) };
  }
  try {
    await deps.release(token, typeof result === "string" ? null : result.error);
  } catch (error) {
    // The claim goes stale after CLAIM_STALE_SECONDS and can be taken over.
    deps.onError?.(error);
  }
  return result;
}
