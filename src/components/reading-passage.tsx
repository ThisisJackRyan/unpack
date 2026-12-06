import Link from "next/link";
import { MetaLine } from "@/components/meta-line";
import { NoCopyText } from "@/components/no-copy";
import { TrimmedNote } from "@/components/trimmed-note";
import { backLink, card, primaryButtonLarge } from "@/components/ui";
import { WIDE_PAGE_ATTR } from "@/components/wide-page";
import { readingParagraphs } from "@/lib/student-reading-view";

// The wording of the passage page's way on.
export const DONE_READING_LABEL = "I’m done reading, go to questions";
export const END_OF_READING_NOTE = "You reached the end. Take your time, then go on when you are ready.";

type Props = {
  back: { href: string; label: string };
  meta: (string | false | null | undefined)[];
  title: string;
  bodyText: string;
  // A linked article cut to the length limit (self-learners only).
  trimmed?: boolean;
  // Page 2, the questions.
  questionsHref: string;
};

// Page 1 of a reading: the passage alone, wide, in large type, then one
// clear way on to the questions. Modeled on an e-reader's reading view
// (Apple Books, Kindle) and Medium's column: a wide page (the shell
// widens, see wide-page.ts) with the text itself held to about 80 to 90
// characters a line, so it is never a wall of long lines; generous line
// height, and the button at the end of the text, where a reader finishes.
// Copy and paste stay off (NoCopyText, see src/lib/anti-copy.ts). Renders
// from the reading alone: never waits on the questions.
export function ReadingPassage({ back, meta, title, bodyText, trimmed = false, questionsHref }: Props) {
  return (
    <div {...WIDE_PAGE_ATTR} className="flex flex-col gap-8">
      <Link href={back.href} className={`${backLink} self-start text-lg`}>
        <span aria-hidden="true">←</span> <span className="break-words">{back.label}</span>
      </Link>

      <article aria-labelledby="reading-title" className={`${card} px-6 py-10 sm:px-12 sm:py-14 lg:px-20 lg:py-16`}>
        <div className="mx-auto flex max-w-[85ch] flex-col gap-10">
          <header className="flex flex-col gap-3">
            <MetaLine className="text-lg font-medium text-ink-700" parts={meta} />
            <h1 id="reading-title" className="text-4xl font-bold tracking-tight break-words text-ink-950 sm:text-5xl">
              {title}
            </h1>
          </header>

          {trimmed && <TrimmedNote />}

          <NoCopyText className="flex flex-col gap-8 text-[1.375rem] leading-[1.8] text-ink-900 sm:text-2xl sm:leading-[1.85]">
            {readingParagraphs(bodyText).map((p, i) => (
              <p key={i} className="break-words whitespace-pre-line">
                {p}
              </p>
            ))}
          </NoCopyText>

          <footer className="flex flex-col items-center gap-5 border-t-2 border-dashed border-ink-200 pt-10 text-center">
            <p className="text-lg text-ink-700">{END_OF_READING_NOTE}</p>
            <Link href={questionsHref} className={`${primaryButtonLarge} w-full sm:w-auto`}>
              {DONE_READING_LABEL} <span aria-hidden="true">→</span>
            </Link>
          </footer>
        </div>
      </article>
    </div>
  );
}
