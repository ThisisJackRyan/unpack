import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { after } from "next/server";
import { ReadingPassage } from "@/components/reading-passage";
import { requireSelfLearner } from "@/lib/account";
import { gradeLevelLabel } from "@/lib/grade-levels";
import { questionCountLabel } from "@/lib/question-modes";
import { questionsPath } from "@/lib/reading-routes";
import { safeErrorFields } from "@/lib/safe-error-fields";
import { ensureSelfQuestions, getSelfReading } from "@/lib/self-readings";
import { sourceHost } from "@/lib/student-reading-view";

// Page 1 of a self-learner's reading: the passage. The questions usually
// started writing when the reading was made (the create action's after());
// this page asks again in the background for a reading opened later (from
// history, say), through the same idempotent entry page 2 polls, so it
// never starts a second write or counts a second generation. It never
// waits on them. The class reading page's budget (see there).
export const maxDuration = 150;

type Props = { params: Promise<{ readingId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { readingId } = await params;
  const account = await requireSelfLearner();
  const reading = await getSelfReading(account.id, readingId);
  return { title: reading ? reading.title : "Reading" };
}

// Owner only: another account's reading is a 404.
export default async function SelfReadingPage({ params }: Props) {
  const { readingId } = await params;
  const account = await requireSelfLearner();
  const reading = await getSelfReading(account.id, readingId);
  if (!reading) notFound();

  const accountId = account.id;
  after(() =>
    ensureSelfQuestions(accountId, reading.id).catch((error) =>
      console.error("SelfReadingPage: background questions failed", { ...safeErrorFields(error), readingId: reading.id }),
    ),
  );

  const host = sourceHost(reading.sourceUrl);
  return (
    <ReadingPassage
      back={{ href: "/learn", label: "Back to your reading" }}
      meta={[gradeLevelLabel(reading.gradeLevel), questionCountLabel(reading.questionCount), host && `From ${host}`]}
      title={reading.title}
      bodyText={reading.bodyText}
      trimmed={reading.bodyTrimmed}
      questionsHref={questionsPath("self", reading.id)}
    />
  );
}
