import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { ReadingPassage } from "@/components/reading-passage";
import { questionCountLabel } from "@/lib/question-modes";
import { questionsPath } from "@/lib/reading-routes";
import { safeErrorFields } from "@/lib/safe-error-fields";
import { getStudentSession, requireStudentSession } from "@/lib/student-auth";
import { ensureStudentQuestions } from "@/lib/student-questions";
import { sourceHost } from "@/lib/student-reading-view";
import { getPublishedReading } from "@/lib/student-readings";

// Page 1 of a class reading: the passage. It never waits on the questions:
// for a unique per student reading it starts writing the student's set in
// the background (after() runs once the page has been sent), so the set is
// usually saved by the time they finish reading. That write is bounded by
// QUESTION_WRITE_DEADLINE_MS (110s, src/lib/ai/settings.ts), and after()
// work counts toward this function's time, so this page keeps the 150s
// budget the old one-page reading had (src/lib/function-budget.test.ts).
export const maxDuration = 150;

type Props = { params: Promise<{ readingId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { readingId } = await params;
  const session = await getStudentSession();
  const reading = session && (await getPublishedReading(session.class.id, readingId));
  return { title: reading ? reading.title : "Reading" };
}

export default async function StudentReadingPage({ params }: Props) {
  const { readingId } = await params;
  const session = await requireStudentSession();
  const reading = await getPublishedReading(session.class.id, readingId);
  if (!reading) notFound();

  if (reading.questionMode === "per_student") {
    const studentId = session.student.id;
    // The same idempotent entry page 2 polls (ensureStudentQuestionsWith):
    // a saved set, a write already running, or a failed one start nothing;
    // otherwise this makes the one claim and the one model call. Logs safe
    // fields only.
    after(() =>
      ensureStudentQuestions(reading.id, studentId).catch((error) =>
        console.error("StudentReadingPage: background questions failed", { ...safeErrorFields(error), readingId: reading.id }),
      ),
    );
  }

  const host = sourceHost(reading.sourceUrl);
  return (
    <ReadingPassage
      back={{ href: "/c", label: `Back to ${session.class.name}` }}
      meta={[questionCountLabel(reading.questionCount), host && `From ${host}`]}
      title={reading.title}
      bodyText={reading.bodyText}
      questionsHref={questionsPath("class", reading.id)}
    />
  );
}
