// The questions page's wait (page 2 of the reading flow): what it shows
// for each status its poll gets back, and when it asks again. No imports,
// so the browser bundle stays small and tests drive every step.
//
// The page renders the questions straight away when they are saved. If
// not, it shows "Writing your questions…" and asks the server (a server
// action, questionsStatusAction) for the status: at once, then after
// POLL_FIRST_DELAY_MS, growing by POLL_BACKOFF up to POLL_MAX_DELAY_MS
// between asks. Asking also starts the write when nothing ever started it
// (a deep link), idempotently (see ensureStudentQuestionsWith). After
// POLL_CAP_MS of waiting it stops and offers Try again ("slow"), so a
// stuck tab never polls forever; Try again starts a fresh wait. The cap is
// a client timer from the moment the wait began (the page mounting, or Try
// again), not the time the next answer arrives: the first ask can itself
// run the whole write (up to 110s), and the note still shows at 60s.

// What the server says about a reading's questions. Messages are already
// the reader's (student or self-learner) copy.
export type QuestionsStatus =
  | { kind: "ready" }
  | { kind: "pending" }
  // The last write failed: Try again starts another.
  | { kind: "failed"; message: string }
  // A limit, not an error (an amber note). `retry`: Try again can help
  // later (a break), else it can't (ask the teacher).
  | { kind: "limit"; message: string; retry: boolean }
  // Question writing is unavailable: coming back later is the fix.
  | { kind: "unavailable"; message: string }
  | { kind: "not_found" };

export const POLL_FIRST_DELAY_MS = 1_500;
export const POLL_BACKOFF = 1.5;
export const POLL_MAX_DELAY_MS = 5_000;
// About a minute of waiting, then Try again. A write can run longer (the
// write deadline is 110s), so Try again never cuts it off: it only asks
// again, and a live write answers "pending".
export const POLL_CAP_MS = 60_000;

// The wait before ask number `asked` (1 for the ask after the first).
export function pollDelayMs(asked: number): number {
  const n = Math.max(0, asked - 1);
  return Math.min(POLL_MAX_DELAY_MS, Math.round(POLL_FIRST_DELAY_MS * POLL_BACKOFF ** n));
}

// What the page shows: still waiting (and asking), the questions landing
// (it refreshes into the form), slow (stopped asking, Try again), or one
// of the settled statuses.
export type PollView =
  | { kind: "waiting" }
  | { kind: "ready" }
  | { kind: "slow" }
  | { kind: "failed"; message: string }
  | { kind: "limit"; message: string; retry: boolean }
  | { kind: "unavailable"; message: string }
  | { kind: "not_found" };

export type PollStep = { view: PollView; nextDelayMs: number | null };

// After an ask: what to show and, while waiting, how long until the next
// ask (null: stop asking). `elapsedMs` is the time since this wait began
// (the page opened, or Try again); `asked` how many asks so far, this one
// included. A failed request (the network, a 504) counts as pending: the
// write may well be running, and the cap still ends the wait.
export function nextPollStep(status: QuestionsStatus | null, elapsedMs: number, asked: number): PollStep {
  if (status === null || status.kind === "pending") {
    if (elapsedMs >= POLL_CAP_MS) return { view: { kind: "slow" }, nextDelayMs: null };
    const delay = pollDelayMs(asked);
    return { view: { kind: "waiting" }, nextDelayMs: Math.max(0, Math.min(delay, POLL_CAP_MS - elapsedMs)) };
  }
  return { view: status, nextDelayMs: null };
}

// The cap timer fired: a wait still asking turns "slow" (asks stop); a
// settled view stays as it is.
export function capView(view: PollView): PollView {
  return view.kind === "waiting" ? { kind: "slow" } : view;
}

// What the wait's live region says (it stays mounted, so each change is
// read out once). Waiting says nothing more: the "Writing your
// questions…" line is already there. Ready says nothing here either: the
// wait unmounts as the page refreshes into the form, so the page's own
// QuestionsArrived region says QUESTIONS_READY_ANNOUNCEMENT.
export const QUESTIONS_READY_ANNOUNCEMENT = "Your questions are ready.";
export const SLOW_MESSAGE = "This is taking longer than usual.";

export function waitAnnouncement(view: PollView): string {
  switch (view.kind) {
    case "slow":
      return SLOW_MESSAGE;
    case "failed":
    case "limit":
    case "unavailable":
      return view.message;
    default:
      return "";
  }
}

// Whether the view offers Try again.
export function canRetry(view: PollView): boolean {
  switch (view.kind) {
    case "slow":
    case "failed":
      return true;
    case "limit":
      return view.retry;
    default:
      return false;
  }
}
