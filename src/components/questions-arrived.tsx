"use client";

import { useEffect, useRef, useState } from "react";
import { QUESTIONS_READY_ANNOUNCEMENT } from "@/lib/questions-poll";

// Page 2's "the questions just arrived" announcement. Rendered in the same
// place whether the page shows the wait or the questions, so it stays
// mounted across the wait's router.refresh and sees `ready` turn true.
// Only that change is announced (opening a page that already has its
// questions says nothing). If focus was lost because the wait went away
// (it was on the wait after Try again), it moves to the "Your questions"
// heading (`focusId`, which needs tabIndex={-1}).
export function QuestionsArrived({ ready, focusId }: { ready: boolean; focusId: string }) {
  const [message, setMessage] = useState("");
  const wasReady = useRef(ready);
  useEffect(() => {
    if (ready && !wasReady.current) {
      setMessage(QUESTIONS_READY_ANNOUNCEMENT);
      const active = document.activeElement;
      if (!active || active === document.body) document.getElementById(focusId)?.focus();
    }
    wasReady.current = ready;
  }, [ready, focusId]);
  return (
    <p aria-live="polite" className="sr-only">
      {message}
    </p>
  );
}
