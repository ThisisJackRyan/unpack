import { card } from "@/components/ui";
import { WIDE_PAGE_ATTR } from "@/components/wide-page";

const pulse = "animate-pulse motion-reduce:animate-none";

// Page 1's loading state: the passage's shape (wide, like the page), and
// nothing about questions: the passage never waits on them.
export function PassageSkeleton() {
  return (
    <div {...WIDE_PAGE_ATTR} aria-busy="true" className="flex flex-col gap-8">
      <div className={`h-12 w-48 rounded-2xl bg-ink-200 ${pulse}`} />
      <div className={`${card} px-6 py-10 sm:px-12 sm:py-14 lg:px-20 lg:py-16`}>
        <div className={`mx-auto flex max-w-[85ch] flex-col gap-6 ${pulse}`}>
          <div className="h-5 w-40 rounded-full bg-ink-200" />
          <div className="h-12 w-3/4 rounded-2xl bg-ink-200" />
          {[0, 1, 2].map((p) => (
            <div key={p} className="flex flex-col gap-3 pt-4">
              <div className="h-5 w-full rounded-full bg-ink-100" />
              <div className="h-5 w-full rounded-full bg-ink-100" />
              <div className="h-5 w-11/12 rounded-full bg-ink-100" />
              <div className="h-5 w-2/3 rounded-full bg-ink-100" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// Page 2's loading state: the title and a few question cards, as wide as
// the page (page 2 uses page 1's width, see wide-page.ts). A short
// one (its render only reads what is saved); if the questions are still
// being written, the page itself says so.
export function QuestionsSkeleton() {
  return (
    <div {...WIDE_PAGE_ATTR} aria-busy="true" className={`flex flex-col gap-8 ${pulse}`}>
      <div className="h-12 w-52 rounded-2xl bg-ink-200" />
      <div className="flex flex-col gap-3">
        <div className="h-5 w-32 rounded-full bg-ink-200" />
        <div className="h-10 w-3/4 rounded-2xl bg-ink-200" />
      </div>
      {[0, 1, 2].map((q) => (
        <div key={q} className={`${card} flex flex-col gap-4 p-5 sm:p-6`}>
          <div className="flex gap-4">
            <div className="h-10 w-10 shrink-0 rounded-full bg-ink-200" />
            <div className="h-6 w-4/5 rounded-full bg-ink-200" />
          </div>
          <div className="h-28 rounded-2xl bg-ink-100" />
        </div>
      ))}
    </div>
  );
}
