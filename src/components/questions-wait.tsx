"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { card, primaryButtonLarge } from "@/components/ui";
import { WritingQuestions } from "@/components/writing-questions";
import { LimitNotice } from "@/components/limit-notice";
import { isNextRedirect } from "@/components/answer-form-state";
import {
  canRetry,
  capView,
  nextPollStep,
  POLL_CAP_MS,
  SLOW_MESSAGE,
  waitAnnouncement,
  type PollView,
  type QuestionsStatus,
} from "@/lib/questions-poll";

export { SLOW_MESSAGE };

// Page 2 while the questions aren't saved yet: "Writing your questions…"
// while it asks the server (`check`, a bound server action) on the
// schedule in questions-poll.ts, then a refresh into the answer form once
// they are ready. A failed write, a limit, or a minute with no answer
// shows its note instead, with Try again where that can help (`check`
// with retry, which starts another write; still idempotent). Checking
// also starts the write if nothing had (a deep link to this page).
//
// The "taking longer" note comes from a timer started with each wait, so
// it shows at POLL_CAP_MS even while an ask is still running (the first
// ask can be the one doing the write). An answer that lands after that
// still counts: ready refreshes into the form, a failure shows its note.
//
// Screen readers: one live region stays mounted and says each settled
// view once (waitAnnouncement). Try again moves focus to the wait itself,
// since the button it was on goes away while the next ask runs.
export function QuestionsWait({ check }: { check: (retry: boolean) => Promise<QuestionsStatus> }) {
  const router = useRouter();
  const [view, setView] = useState<PollView>({ kind: "waiting" });
  // Each wait: the page opening (no retry), then each Try again.
  const [wait, setWait] = useState({ id: 0, retry: false });
  const regionRef = useRef<HTMLDivElement>(null);
  // The latest action, without restarting the wait when the page
  // re-renders with a new one.
  const checkRef = useRef(check);
  useEffect(() => {
    checkRef.current = check;
  }, [check]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    let asked = 0;
    let retry = wait.retry;
    let capped = false;
    const cap = setTimeout(() => {
      capped = true;
      clearTimeout(timer);
      setView(capView);
    }, POLL_CAP_MS);
    const ask = async () => {
      let status: QuestionsStatus | null = null;
      try {
        status = await checkRef.current(retry);
      } catch (error) {
        // Next has already navigated (no session: /join).
        if (isNextRedirect(error)) return;
        status = null;
      }
      retry = false;
      if (stopped) return;
      asked += 1;
      const step = nextPollStep(status, capped ? POLL_CAP_MS : Date.now() - started, asked);
      if (step.nextDelayMs === null) clearTimeout(cap);
      setView(step.view);
      // Ready: the server render now has the questions. Not found: its 404.
      if (step.view.kind === "ready" || step.view.kind === "not_found") router.refresh();
      if (step.nextDelayMs !== null) timer = setTimeout(ask, step.nextDelayMs);
    };
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(cap);
    };
  }, [router, wait]);

  const tryAgain = canRetry(view) ? (
    <button
      type="button"
      onClick={() => {
        setView({ kind: "waiting" });
        setWait((w) => ({ id: w.id + 1, retry: true }));
        regionRef.current?.focus();
      }}
      className={`${primaryButtonLarge} self-start`}
    >
      Try again
    </button>
  ) : null;

  return (
    <div ref={regionRef} tabIndex={-1} className="flex flex-col gap-5 rounded-3xl outline-none">
      <p aria-live="polite" className="sr-only">
        {waitAnnouncement(view)}
      </p>
      <WaitView view={view} tryAgain={tryAgain} />
    </div>
  );
}

// The visible part. Its notes are plain text: the live region above reads
// them out.
function WaitView({ view, tryAgain }: { view: PollView; tryAgain: React.ReactNode }) {
  switch (view.kind) {
    case "waiting":
    case "ready":
    case "not_found":
      return <WritingQuestions />;
    case "slow":
      return (
        <div className="flex flex-col items-start gap-5">
          <p className="text-lg font-medium text-ink-700">{SLOW_MESSAGE}</p>
          {tryAgain}
        </div>
      );
    case "failed":
      return (
        <div className={`${card} flex flex-col items-start gap-5 p-6`}>
          <p className="text-lg text-ink-700">
            {view.message}
          </p>
          {tryAgain}
        </div>
      );
    case "limit":
      return (
        <div className="flex flex-col items-start gap-5">
          <LimitNotice large announce={false}>
            {view.message}
          </LimitNotice>
          {tryAgain}
        </div>
      );
    case "unavailable":
      // Coming back later is the fix, so no Try again.
      return (
        <div className={`${card} flex flex-col items-start gap-5 p-6`}>
          <p className="text-lg text-ink-700">
            {view.message}
          </p>
        </div>
      );
  }
}
