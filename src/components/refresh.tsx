"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { primaryButtonLarge } from "@/components/ui";
import { WritingQuestions } from "@/components/writing-questions";
import { pollDelayMs } from "@/lib/questions-poll";

// While another request writes the questions (the teacher's reading page,
// while a background write runs), the page asks again with the same
// backoff as the questions page (pollDelayMs: 1.5s, growing by 1.5x up to
// 5s; router.refresh re-runs the server lookup and keeps this component's
// state). After capMs (a timer from when the wait began) it stops and
// offers a button instead, so a stuck tab doesn't poll forever.
export function PendingRefresh({ capMs, label }: { capMs: number; label?: string }) {
  const router = useRouter();
  // Each wait: the page opening, then each Try again.
  const [wait, setWait] = useState(0);
  const [waiting, setWaiting] = useState(true);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let asked = 0;
    const schedule = () => {
      asked += 1;
      timer = setTimeout(() => {
        router.refresh();
        schedule();
      }, pollDelayMs(asked));
    };
    schedule();
    const cap = setTimeout(() => {
      clearTimeout(timer);
      setWaiting(false);
    }, capMs);
    return () => {
      clearTimeout(timer);
      clearTimeout(cap);
    };
  }, [router, capMs, wait]);

  return waiting ? (
    <WritingQuestions label={label} />
  ) : (
    <div role="status" className="flex flex-col items-start gap-5">
      <p className="text-lg font-medium text-ink-700">This is taking longer than usual.</p>
      <TryAgainButton
        onClick={() => {
          setWaiting(true);
          setWait((n) => n + 1);
        }}
      />
    </div>
  );
}

// For the error view: asks the server again (a failed write saved nothing,
// so the next open tries once more).
export function RetryButton() {
  const router = useRouter();
  return <TryAgainButton onClick={() => router.refresh()} />;
}

function TryAgainButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`${primaryButtonLarge} self-start`}>
      Try again
    </button>
  );
}
