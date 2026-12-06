// What a new reading's create starts after it saves: the questions, in the
// background (after()), past the response. Over injected dependencies so
// tests count exactly what gets scheduled; the actions
// (src/app/teacher/classes/[id]/readings/actions.ts and
// src/app/learn/new/actions.ts) bind the real ones.
//
// Only a fresh create starts anything. A create-token retry (create-token.ts)
// that lands on the reading already saved, whether by the token lookup, the
// in-transaction check, or the unique index backstop, schedules nothing and
// takes no claim: the first create already started (or tried to start) the
// write, and the reading's pages show whatever state it is in. If that
// first write never started (its function stopped between the insert and
// the claim) or failed, the pages' own flow (the teacher's Generate or Try
// again button, the self-learner's ensureSelfQuestions on page load) takes
// the claim then, so there is still at most one write at a time.

import type { GradeLevel } from "./grade-levels";
import { effectiveGradeLevel } from "./grade-levels";
import type { ReadingDraft } from "./readings";
import type { SharedStart } from "./shared-generation";
import type { ReadingRef } from "./shared-questions";
import { safeErrorFields, type SafeErrorFields } from "./safe-error-fields";

export type TeacherSetInput = { bodyText: string; gradeLevel: GradeLevel; questionCount: number };

export type TeacherSetStartDeps = {
  // isQuestionWritingConfigured.
  isConfigured: () => boolean;
  // claimSharedGeneration(ref, true): claims the write and counts it.
  claim: (ref: ReadingRef) => Promise<SharedStart>;
  // writeClaimedSharedSet: never throws.
  write: (ref: ReadingRef, token: string, input: TeacherSetInput) => Promise<unknown>;
  // after().
  schedule: (task: () => Promise<unknown>) => void;
  // Safe fields only.
  logClaimFailed: (fields: SafeErrorFields & { readingId: string }) => void;
};

export type TeacherCreated =
  | { readingId: string; existing: true }
  | { readingId: string; existing: false; draft: ReadingDraft };

// "Create & generate" for a teacher's new reading. Returns whether the
// reading page should get ?generate=1 (start the write itself, through its
// Generate action, which has every message).
//
// - Not asked, or a per-student reading: nothing to write, no flag.
// - A retry onto an existing reading: nothing scheduled, no claim, no flag
//   (see the top of this file). The page shows "Writing questions…" while
//   the first create's write runs, the set once saved, its failure, or the
//   Generate button when nothing ever started.
// - A fresh shared draft: the claim and count before answering (fast), so
//   the page opens with the write running; the model call runs in after()
//   with the SAVED row's text and settings (the draft this create
//   inserted). Flag instead when question writing isn't set up, the owner
//   wasn't noted, or the claim couldn't be made. At the question limit the
//   claim stores "rate_limited" and the page says so (no flag).
export async function startTeacherSetAfterCreate(
  classId: string,
  created: TeacherCreated,
  generateAsked: boolean,
  owner: { teacherId: string; classGrade: GradeLevel } | null,
  deps: TeacherSetStartDeps,
): Promise<boolean> {
  if (!generateAsked || created.existing) return false;
  const { draft, readingId } = created;
  if (draft.questionMode !== "shared") return false;
  if (!owner || !deps.isConfigured()) return true;
  const ref: ReadingRef = { classId, readingId, teacherId: owner.teacherId };
  let start: SharedStart;
  try {
    start = await deps.claim(ref);
  } catch (error) {
    deps.logClaimFailed({ ...safeErrorFields(error), readingId });
    return true;
  }
  if (start.status === "rate_limited") return false;
  if (start.status !== "claimed") return true;
  const { token } = start;
  const input: TeacherSetInput = {
    bodyText: draft.bodyText,
    gradeLevel: effectiveGradeLevel(draft.gradeLevel, owner.classGrade),
    questionCount: draft.questionCount,
  };
  deps.schedule(() => deps.write(ref, token, input));
  return false;
}

export type SelfQuestionsStartDeps = {
  // ensureSelfQuestions: the idempotent entry the reading pages use too.
  ensureQuestions: (accountId: string, readingId: string) => Promise<unknown>;
  // after().
  schedule: (task: () => Promise<unknown>) => void;
  // Safe fields only.
  logFailed: (fields: SafeErrorFields & { readingId: string }) => void;
};

// A self-learner's new reading: its questions start after the redirect is
// sent, only when this create inserted the reading (created is set only
// for status "created"; see self-reading-create.ts). One claim and one
// counted generation, however many of the create, page 1 and page 2 ask;
// a failure is stored by the claim's release, so page 2 shows Try again.
export function startSelfQuestionsAfterCreate(
  created: { accountId: string; readingId: string } | undefined,
  deps: SelfQuestionsStartDeps,
): void {
  if (!created) return;
  deps.schedule(() =>
    deps.ensureQuestions(created.accountId, created.readingId).catch((error) => deps.logFailed({ ...safeErrorFields(error), readingId: created.readingId })),
  );
}
