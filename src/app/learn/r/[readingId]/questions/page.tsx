import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ClearAnswerDrafts } from "@/components/answer-form";
import { AnswerReview } from "@/components/answer-parts";
import { Banner } from "@/components/banner";
import { PassCelebration } from "@/components/celebration";
import { SelfAnswerForm } from "@/components/reading-answer-form";
import { QuestionsWait } from "@/components/questions-wait";
import { READINGS_HOME_LABEL, REREAD_LABEL } from "@/components/reread-label";
import { QuestionsArrived } from "@/components/questions-arrived";
import { MetaLine } from "@/components/meta-line";
import { WIDE_PAGE_ATTR } from "@/components/wide-page";
import { backLink, primaryButtonLarge, secondaryButtonLarge } from "@/components/ui";
import { requireSelfLearner } from "@/lib/account";
import { gradeLevelLabel } from "@/lib/grade-levels";
import { questionCountLabel } from "@/lib/question-modes";
import { soloAnnouncement, soloStage, type SoloStage } from "@/lib/self-answers-core";
import { readingPath, readingsHomePath } from "@/lib/reading-routes";
import { getSelfReading, loadSelfProgress, readSelfQuestions } from "@/lib/self-readings";
import type { StudentQuestion } from "@/lib/student-questions-core";
import { sourceHost } from "@/lib/student-reading-view";
import {
  elapsedMs,
  instanceAgeMs,
  logPageReady,
  monotonicNow,
  pageRequestKind,
  type PageReadySource,
} from "@/lib/timing-log";
import { MAX_TRIES } from "@/lib/validate-answers";
import { selfQuestionsStatusAction, submitSelfAnswersAction } from "../actions";

// Page 2 of a self-learner's reading: the questions. It renders the saved
// set straight away, or waits for it (QuestionsWait), which also starts
// the write if nothing has. The answer check runs in this page's server
// action (EFFORT_CHECK_DEADLINE_MS, 60s) and a write the status action
// starts is bounded by QUESTION_WRITE_DEADLINE_MS (110s): the class
// questions page's budget (see there).
export const maxDuration = 150;

type Props = { params: Promise<{ readingId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { readingId } = await params;
  const account = await requireSelfLearner();
  const reading = await getSelfReading(account.id, readingId);
  return { title: reading ? `Questions: ${reading.title}` : "Questions" };
}

// The self-learner's questions: answers with the effort check and nudges,
// 3 tries. A pass is done; after the last try (or every check) they see
// the nudges and move on. No note to a teacher, no challenge. Owner only:
// another account's reading is a 404. "Reread the passage" goes back to
// page 1, and unsent answers are kept in the browser (answer-drafts.ts).
export default async function SelfQuestionsPage({ params }: Props) {
  const started = monotonicNow();
  const { readingId } = await params;
  const account = await requireSelfLearner();
  const reading = await getSelfReading(account.id, readingId);
  const logReady = async (source: PageReadySource, questionsMs: number) =>
    logPageReady({
      readingId: reading?.id,
      mode: "self",
      path: "self",
      source,
      questionsMs,
      totalMs: elapsedMs(started),
      request: pageRequestKind(await headers()),
      instanceAgeMs: instanceAgeMs(),
    });
  if (!reading) {
    await logReady("not_found", 0);
    notFound();
  }

  // A read only: never waits on the model.
  const questionsStarted = monotonicNow();
  const questions = await readSelfQuestions(account.id, reading.id);
  const questionsMs = elapsedMs(questionsStarted);
  const stage = questions.length > 0 ? soloStage(await loadSelfProgress(account.id, reading.id)) : null;
  await logReady(questions.length > 0 ? "cached" : "pending", questionsMs);
  const host = sourceHost(reading.sourceUrl);

  return (
    <div {...WIDE_PAGE_ATTR} className="flex flex-col gap-8">
      <Link href={readingPath("self", reading.id)} className={`${backLink} self-start text-lg`}>
        <span aria-hidden="true">←</span> {REREAD_LABEL}
      </Link>

      <div className="flex flex-col gap-2">
        <MetaLine
          className="text-lg font-medium text-ink-700"
          parts={[gradeLevelLabel(reading.gradeLevel), questionCountLabel(reading.questionCount), host && `From ${host}`]}
        />
        <h1 id="reading-title" className="text-4xl font-bold tracking-tight break-words text-ink-950">
          {reading.title}
        </h1>
      </div>

      {/* Stays mounted while the stage changes, so a screen reader hears the
          result of a check. */}
      <p aria-live="polite" className="sr-only">
        {stage ? soloAnnouncement(stage) : ""}
      </p>

      {/* Says "Your questions are ready." when the wait refreshes into them. */}
      <QuestionsArrived ready={stage !== null} focusId="questions-heading" />

      <section aria-labelledby="questions-heading" className="flex flex-col gap-5">
        <h2 id="questions-heading" tabIndex={-1} className="text-2xl font-bold tracking-tight text-ink-950 outline-none">
          Your questions
        </h2>

        {stage ? (
          <>
            <SoloQuestions readingId={reading.id} accountId={account.id} questions={questions} stage={stage} />
            {stage.kind !== "answer" && <ClearAnswerDrafts mode="self" readingId={reading.id} ownerId={account.id} />}
          </>
        ) : (
          // Not saved yet: wait for it (and start it if nothing has).
          <QuestionsWait check={selfQuestionsStatusAction.bind(null, reading.id)} />
        )}
      </section>

      <Link href={readingsHomePath("self")} className={`${backLink} self-start`}>
        {READINGS_HOME_LABEL}
      </Link>
    </div>
  );
}

function SoloQuestions({
  readingId,
  accountId,
  questions,
  stage,
}: {
  readingId: string;
  accountId: string;
  questions: StudentQuestion[];
  stage: SoloStage;
}) {
  switch (stage.kind) {
    case "answer":
      return (
        <SelfAnswerForm
          action={submitSelfAnswersAction.bind(null, readingId)}
          readingId={readingId}
          ownerId={accountId}
          questions={questions}
          stage={stage}
        />
      );
    case "passed":
      return (
        <>
          <Banner tone="done" title="You passed! Nice work.">
            This reading is done. Here are your answers.
          </Banner>
          <PassCelebration tryNumber={stage.attempt?.tryNumber} readingId={readingId} />
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults={false} />}
          <NextSteps />
        </>
      );
    case "moved_on":
      return (
        <>
          <Banner
            tone="info"
            title={stage.reason === "tries" ? `You used all ${MAX_TRIES} tries.` : "We couldn’t check your answers this time."}
          >
            {stage.attempt
              ? "Here is what you wrote last time, with tips for next time. You can move on whenever you’re ready."
              : "You can move on whenever you’re ready."}
          </Banner>
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults />}
          <NextSteps />
        </>
      );
  }
}

function NextSteps() {
  return (
    <div className="flex flex-col gap-3 sm:flex-row">
      <Link href="/learn/new" className={primaryButtonLarge}>
        Start a new reading
      </Link>
      <Link href="/learn/history" className={secondaryButtonLarge}>
        See your history
      </Link>
    </div>
  );
}
