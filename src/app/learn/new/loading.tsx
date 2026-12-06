import { card } from "@/components/ui";

// /learn/new's loading state: the new reading form's shape (back link,
// title, the allowance line, then the form card: Source choices, Link,
// Title, the Questions row and the buttons), so the page doesn't jump from
// a list to a form. The widths match the page (max-w-2xl).
export default function NewReadingLoading() {
  const bar = "rounded-full bg-ink-200";
  const faint = "rounded-full bg-ink-100";
  const box = "h-12 rounded-2xl border-2 border-ink-200 bg-ink-50";
  return (
    <div aria-busy="true" className="mx-auto flex w-full max-w-2xl animate-pulse flex-col gap-6 motion-reduce:animate-none">
      <span className="sr-only">Loading</span>
      <div className="flex h-12 items-center">
        <div className={`h-5 w-44 ${bar}`} />
      </div>
      <div className="flex flex-col gap-3">
        <div className="h-10 w-56 rounded-2xl bg-ink-200" />
        <div className={`h-5 w-64 max-w-full ${faint}`} />
      </div>
      <div className={`${card} flex flex-col gap-8 p-6 sm:p-8`}>
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-3">
            <div className={`h-5 w-20 ${bar}`} />
            <div className="grid gap-3 sm:grid-cols-2">
              {[0, 1].map((i) => (
                <div key={i} className="flex h-14 items-center gap-3 rounded-2xl border-2 border-ink-200 px-4">
                  <div className="h-5 w-5 shrink-0 rounded-full border-2 border-ink-300" />
                  <div className={`h-5 w-28 ${bar}`} />
                </div>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className={`h-5 w-12 ${bar}`} />
            <div className={box} />
            <div className={`h-4 w-64 max-w-full ${faint}`} />
          </div>
          <div className="flex flex-col gap-2">
            <div className={`h-5 w-28 ${bar}`} />
            <div className={box} />
          </div>
        </div>
        <div className="flex flex-col gap-6 border-t border-ink-200 pt-8">
          <div className={`h-5 w-24 ${bar}`} />
          <div className="grid gap-6 sm:grid-cols-2">
            {[0, 1].map((i) => (
              <div key={i} className="flex flex-col gap-2">
                <div className={`h-5 w-32 ${bar}`} />
                <div className={box} />
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-col-reverse gap-3 border-t border-ink-200 pt-6 sm:flex-row sm:justify-end">
          <div className="h-12 rounded-2xl border-2 border-ink-200 sm:w-28" />
          <div className="h-12 rounded-2xl bg-ink-200 sm:w-40" />
        </div>
      </div>
    </div>
  );
}
