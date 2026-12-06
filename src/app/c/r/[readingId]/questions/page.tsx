import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { QuestionsWait } from "@/components/questions-wait";
import { READINGS_HOME_LABEL, REREAD_LABEL } from "@/components/reread-label";
import { QuestionsArrived } from "@/components/questions-arrived";
import { backLink, card } from "@/components/ui";
import { questionCountLabel } from "@/lib/question-modes";
import {
  answerStage,
  SEND_NOTE_LEAD,
  stageAnnouncement,
  stageStatus,
  stageWaitsForTeacher,
  TEACHER_CAN_GIVE_TRY,
  type AnswerStage,
} from "@/lib/reading-progress";
import { loadReadingProgress } from "@/lib/reading-progress-db";
import { getStudentSession, requireStudentSession } from "@/lib/student-auth";
import type { StudentQuestion } from "@/lib/student-questions-core";
import { sourceHost } from "@/lib/student-reading-view";
import { readingPath, readingsHomePath } from "@/lib/reading-routes";
import { getPublishedReading, loadStudentQuestions } from "@/lib/student-readings";
import { elapsedMs, instanceAgeMs, logPageReady, monotonicNow, pageRequestKind } from "@/lib/timing-log";
import { MAX_TRIES } from "@/lib/validate-answers";
import { questionsStatusAction, sendChallengeAction, submitAnswersAction } from "../actions";
import { ClearAnswerDrafts } from "@/components/answer-form";
import { ClassAnswerForm } from "@/components/reading-answer-form";
import { AnswerReview } from "@/components/answer-parts";
import { Banner, BANNER_TITLE } from "@/components/banner";
import { PassCelebration } from "@/components/celebration";
import { ChallengeForm } from "../challenge-form";
import { RetryButton } from "@/components/refresh";
import { MetaLine } from "@/components/meta-line";
import { WIDE_PAGE_ATTR } from "@/components/wide-page";
import { StudentReadingStatusBadge } from "@/components/student-reading-status-badge";

// Page 2 of a class reading: the questions, answers and results. It
// renders the saved set straight away; a per-student set that isn't saved
// yet shows "Writing your questions…" and asks for it (QuestionsWait),
// which also starts the write if page 1 didn't. The answer check runs in
// this page's server action, and its deadline (EFFORT_CHECK_DEADLINE_MS,
// 60s, every model call and retry included) fits well inside this budget,
// as does a write the status action starts (QUESTION_WRITE_DEADLINE_MS,
// 110s), so a slow one ends as "timed_out", not as a stopped function.
// Over 60s needs Fluid compute on Vercel Hobby (up to 300s);
// src/lib/function-budget.test.ts checks these numbers.
export const maxDuration = 150;

type Props = { params: Promise<{ readingId: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { readingId } = await params;
  const session = await getStudentSession();
  const reading = session && (await getPublishedReading(session.class.id, readingId));
  return { title: reading ? `Questions: ${reading.title}` : "Questions" };
}

// The questions: answer boxes and one check for all of them, up to 3
// tries (and EFFORT_CHECK_LIMIT checks), then a note to the teacher. A
// passed reading shows its passing answers. "Reread the passage" goes back
// to page 1; unsent answers are kept in the browser (answer-drafts.ts), so
// they are all still here on the way back.
export default async function StudentQuestionsPage({ params }: Props) {
  const started = monotonicNow();
  const { readingId } = await params;
  const session = await requireStudentSession();
  const { reading, view, timing } = await loadStudentQuestions(session, readingId);
  const logReady = async () =>
    logPageReady({
      readingId: reading?.id,
      mode: reading?.questionMode,
      path: "class",
      ...timing,
      totalMs: elapsedMs(started),
      request: pageRequestKind(await headers()),
      instanceAgeMs: instanceAgeMs(),
    });
  if (!reading) {
    await logReady();
    notFound();
  }

  const host = sourceHost(reading.sourceUrl);
  const stage =
    view.kind === "questions" ? answerStage(await loadReadingProgress(session.student.id, reading.id)) : null;
  await logReady();

  return (
    <div {...WIDE_PAGE_ATTR} className="flex flex-col gap-8">
      <Link href={readingPath("class", reading.id)} className={`${backLink} self-start text-lg`}>
        <span aria-hidden="true">←</span> {REREAD_LABEL}
      </Link>

      <div className="flex flex-col gap-2">
        <MetaLine className="text-lg font-medium text-ink-700" parts={[questionCountLabel(reading.questionCount), host && `From ${host}`]} />
        <h1 id="reading-title" className="text-4xl font-bold tracking-tight break-words text-ink-950">
          {reading.title}
        </h1>
      </div>

      {/* Stays mounted while the stage changes, so a screen reader hears the
          result of a check or a sent note. */}
      <p aria-live="polite" className="sr-only">
        {stage ? stageAnnouncement(stage) : ""}
      </p>

      {/* Says "Your questions are ready." when the wait refreshes into them. */}
      <QuestionsArrived ready={view.kind === "questions"} focusId="questions-heading" />

      <section aria-labelledby="questions-heading" className="flex flex-col gap-5">
        <h2 id="questions-heading" tabIndex={-1} className="text-2xl font-bold tracking-tight text-ink-950 outline-none">
          Your questions
        </h2>

        {view.kind === "questions" && stage && (
          <>
            {/* Right after the last try or check, with no note yet: the
                note is next (the class home says the same), and the teacher
                can also give one more try; the note box stays below. Once
                a note is sent: the class home's badge, Waiting for your
                teacher. */}
            {stageStatus(stage) === "waiting" ? (
              <div className="flex flex-col gap-1">
                <p className={`${BANNER_TITLE} text-ink-950`}>{SEND_NOTE_LEAD}</p>
                <p className="text-lg text-ink-700">{TEACHER_CAN_GIVE_TRY}</p>
              </div>
            ) : (
              stageWaitsForTeacher(stage) && (
                <div className="self-start">
                  <StudentReadingStatusBadge audience="student" status={stageStatus(stage)} />
                </div>
              )
            )}
            <QuestionsStage readingId={reading.id} studentId={session.student.id} questions={view.questions} stage={stage} />
            {stage.kind !== "answer" && (
              <ClearAnswerDrafts
                mode="class"
                readingId={reading.id}
                ownerId={session.student.id}
                keepNote={stage.kind === "out_of_tries" || stage.kind === "check_limit"}
              />
            )}
          </>
        )}

        {/* Not saved yet: wait for it (and start it if nothing has). */}
        {view.kind === "pending" && <QuestionsWait check={questionsStatusAction.bind(null, reading.id)} />}

        {/* A shared set that is empty: something changed underneath. */}
        {view.kind === "error" && (
          <div className={`${card} flex flex-col items-start gap-5 p-6`}>
            <p aria-live="polite" className="text-lg text-ink-700">
              {view.message}
            </p>
            <RetryButton />
          </div>
        )}
      </section>

      <Link href={readingsHomePath("class")} className={`${backLink} self-start`}>
        {READINGS_HOME_LABEL}
      </Link>
    </div>
  );
}

function QuestionsStage({
  readingId,
  studentId,
  questions,
  stage,
}: {
  readingId: string;
  studentId: string;
  questions: StudentQuestion[];
  stage: AnswerStage;
}) {
  switch (stage.kind) {
    case "answer":
      return (
        <ClassAnswerForm
          action={submitAnswersAction.bind(null, readingId)}
          readingId={readingId}
          ownerId={studentId}
          questions={questions}
          stage={stage}
        />
      );
    case "passed":
      return (
        <>
          <Banner tone="done" title={stage.byTeacher ? "Your teacher accepted your answers." : "You passed! Nice work."}>
            {stage.byTeacher ? "This reading is done. Nice work sticking with it!" : "This reading is done. Here are your answers."}
          </Banner>
          {!stage.byTeacher && <PassCelebration tryNumber={stage.attempt?.tryNumber} readingId={readingId} />}
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults={false} />}
        </>
      );
    case "out_of_tries":
      return (
        <>
          <Banner tone="info" title={stage.extraTry ? "That was your extra try." : `You used all ${MAX_TRIES} tries.`}>
            Here is what you wrote last time, with tips.
          </Banner>
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults />}
          <ChallengeForm
            action={sendChallengeAction.bind(null, readingId)}
            draft={{ mode: "class", readingId, ownerId: studentId }}
            intro={
              stage.extraTry
                ? "If you think you did your best, you can send your teacher a note. They will read your answers and your note."
                : `You tried ${MAX_TRIES} times. If you think you did your best, tell your teacher why. They will read your answers and your note.`
            }
          />
        </>
      );
    case "check_limit":
      // Every check is used (some failed on our side), so answering stops
      // here, tries left or not; the note is the way forward.
      return (
        <>
          <Banner tone="info" title="We couldn’t check your answers.">
            {stage.attempt ? "Your teacher will read your answers and your note." : "Your teacher will read your note."}
          </Banner>
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults />}
          <ChallengeForm action={sendChallengeAction.bind(null, readingId)} draft={{ mode: "class", readingId, ownerId: studentId }} />
        </>
      );
    case "challenged":
      return (
        <>
          {stage.status === "open" ? (
            <Banner tone="info" title="Sent! Your teacher will take a look.">
              {/* No saved try when every check failed (the check limit). */}
              {stage.attempt ? "You can read your answers below while you wait." : "Check back here later."}
            </Banner>
          ) : (
            <Banner tone="info" title="Your teacher read your note.">
              Thanks for telling them how it went. Ask your teacher if you want to talk about this one.
            </Banner>
          )}
          {stage.attempt && <AnswerReview questions={questions} answers={stage.attempt.answers} showResults />}
        </>
      );
  }
}
