// The questions page's status (see questions-poll.ts) from a question
// lookup, for class students and self-learners. Pure, so tests cover every
// case; the copy is the read view's own (student-reading-view.ts,
// self-questions-core.ts).

import { formatNextFree, type RetryClock } from "./local-time";
import type { QuestionsStatus } from "./questions-poll";
import { allowanceLimitMessage } from "./self-allowance";
import { selfQuestionsView, type SelfEnsureResult } from "./self-questions-core";
import type { EnsureResult } from "./student-questions-core";
import { perStudentView, QUESTIONS_ERROR_MESSAGE, type StudentReadingView } from "./student-reading-view";

// The weekly allowance note's title, as AllowanceLimit (learn/allowance.tsx).
export const ALLOWANCE_LIMIT_TITLE = "You’re all caught up for this week.";

function statusFromView(view: StudentReadingView): QuestionsStatus {
  switch (view.kind) {
    case "questions":
      return { kind: "ready" };
    case "pending":
      return { kind: "pending" };
    case "error":
      return { kind: "failed", message: view.message };
    case "unavailable":
      return { kind: "unavailable", message: view.message };
    // A break: Try again works once it ends.
    case "throttled":
    // Try again works once the teacher used "Let them try again".
    case "calls_used_up":
      return { kind: "limit", message: view.message, retry: true };
    // The reading is full: only the teacher can help, so no Try again.
    case "limit_reached":
      return { kind: "limit", message: view.message, retry: false };
    case "not_found":
      return { kind: "not_found" };
  }
}

// A class student's own (per-student) set.
export function studentQuestionsStatus(result: EnsureResult, clock: RetryClock | null = null): QuestionsStatus {
  if (result.status === "failed") return { kind: "failed", message: QUESTIONS_ERROR_MESSAGE };
  return statusFromView(perStudentView(result, clock));
}

// A shared set: published only when full, so empty means something
// changed underneath (sharedView's error).
export function sharedQuestionsStatus(count: number): QuestionsStatus {
  return count > 0 ? { kind: "ready" } : { kind: "failed", message: QUESTIONS_ERROR_MESSAGE };
}

// A self-learner's set. At the weekly allowance (a released reading's Try
// again with every slot in use) the note says when the next slot frees
// up, as the reading page's AllowanceLimit does.
export function selfQuestionsStatus(result: SelfEnsureResult, clock: RetryClock): QuestionsStatus {
  if (result.status === "failed") return { kind: "failed", message: QUESTIONS_ERROR_MESSAGE };
  if (result.status === "limit_reached") {
    const { state } = result;
    const when = state.nextFreeAt ? formatNextFree(state.nextFreeAt, clock.now, clock.timeZone, clock.utcLabel) : "soon";
    return { kind: "limit", message: `${ALLOWANCE_LIMIT_TITLE} ${allowanceLimitMessage(state.used, when)}`, retry: true };
  }
  return statusFromView(selfQuestionsView(result, clock));
}
