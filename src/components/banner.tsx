import { CheckIcon } from "./answer-parts";
import { StarBadge } from "./illustrations";

// The result banner on a reading page (student and self-learner): green
// with a check (and a star badge) when done, primary otherwise. Never red:
// nothing here is an error. The title is the result heading after a
// check: a size down on phones, balanced lines and a snug line height, so
// a long one ("We couldn’t check your answers this time.") wraps evenly
// instead of leaving one word on its own line.
export const BANNER_TITLE = "text-xl leading-snug font-bold text-balance sm:text-2xl sm:leading-tight";

export function Banner({ tone, title, children }: { tone: "done" | "info"; title: string; children: React.ReactNode }) {
  const done = tone === "done";
  return (
    <div
      className={`flex items-center gap-3 rounded-3xl border-2 px-5 py-5 sm:gap-4 sm:px-6 ${
        done ? "border-success-200 bg-success-50 text-success-950" : "border-primary-200 bg-primary-50 text-primary-950"
      }`}
    >
      {done && (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center self-start rounded-full bg-success-600 text-white sm:h-11 sm:w-11">
          <CheckIcon className="h-5 w-5 sm:h-6 sm:w-6" />
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className={BANNER_TITLE}>{title}</p>
        <p className="text-lg text-pretty">{children}</p>
      </div>
      {done && <StarBadge className="hidden h-24 w-20 shrink-0 sm:block" />}
    </div>
  );
}
