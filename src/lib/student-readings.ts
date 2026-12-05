import "server-only";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Reading } from "@/db/schema";
import { isUuid } from "./classes";
import { listSharedQuestions } from "./shared-questions-db";
import type { StudentSession } from "./student-lookup";
import { getOrCreateStudentQuestions, readStudentQuestions, type GetStudentQuestionsOptions } from "./student-questions";
import { PENDING_RETRY_AFTER_MS } from "./student-questions-core";
import type { RetryClock } from "./local-time";
import { perStudentView, sharedView, type StudentReadingView } from "./student-reading-view";
import { elapsedMs, monotonicNow, pageReadySource, type Clock, type PageReadySource } from "./timing-log";

// Server-only reading queries for students. Every one is scoped to the
// student's own class and to published readings: a draft, or a reading in
// another class, is "not found", the same as an id that doesn't exist.

export type StudentReading = Pick<
  Reading,
  "id" | "title" | "questionCount" | "questionMode" | "bodyText" | "sourceUrl"
>;

// The class's published readings, with the student's status on each, are
// listReadingsWithStatus (reading-progress-db.ts).

export async function getPublishedReading(
  classId: string,
  readingId: string,
): Promise<StudentReading | undefined> {
  if (!isUuid(readingId)) return undefined;
  const [row] = await db
    .select({
      id: schema.readings.id,
      title: schema.readings.title,
      questionCount: schema.readings.questionCount,
      questionMode: schema.readings.questionMode,
      bodyText: schema.readings.bodyText,
      sourceUrl: schema.readings.sourceUrl,
    })
    .from(schema.readings)
    .where(
      and(
        eq(schema.readings.id, readingId),
        eq(schema.readings.classId, classId),
        eq(schema.readings.status, "published"),
      ),
    )
    .limit(1);
  return row;
}

// timing: for the questions.page_ready log (timing-log.ts). questionsMs
// covers resolving the questions only (the reading lookup is before it).
export type StudentReadingTiming = { source: PageReadySource; questionsMs: number };

export type StudentReadingPage =
  | { reading: StudentReading; view: StudentReadingView; timing: StudentReadingTiming }
  | { reading: null; view: { kind: "not_found" }; timing: StudentReadingTiming };

// The reading and what to show for it, writing a per-student set on the
// spot if it isn't saved (as long as a model call). The pages no longer
// do this (see loadStudentQuestions); scripts/check-student-join.ts still
// drives the write through it.
export async function loadStudentReading(
  session: StudentSession,
  readingId: string,
  // For scripts/check-student-join.ts (a mock model); the app passes none.
  options: GetStudentQuestionsOptions = {},
  // Now and the reader's zone, for a "Try again" retry time.
  clock: RetryClock | null = null,
  // Monotonic milliseconds, for timing.questionsMs.
  now: Clock = monotonicNow,
): Promise<StudentReadingPage> {
  const reading = await getPublishedReading(session.class.id, readingId);
  if (!reading) return { reading: null, view: { kind: "not_found" }, timing: { source: "not_found", questionsMs: 0 } };
  const started = now();
  let generated = false;
  const view =
    reading.questionMode === "shared"
      ? sharedView(await listSharedQuestions(reading.id))
      : perStudentView(
          await getOrCreateStudentQuestions(reading.id, session.student.id, {
            ...options,
            onWrite: () => (generated = true),
          }),
          clock,
        );
  const timing = {
    source: pageReadySource(view, reading.questionMode, generated),
    questionsMs: elapsedMs(started, now),
  };
  if (view.kind === "not_found") return { reading: null, view, timing };
  return { reading, view, timing };
}

// Page 2's first render (the questions page): the reading and its saved
// questions, read only. It never writes and never waits on the model: a
// per-student set that isn't saved yet is "pending", and the page's
// QuestionsWait asks for it (and starts it, idempotently, if nothing has).
// That is the fix for the old page waiting a whole model call before it
// showed anything.
export async function loadStudentQuestions(
  session: StudentSession,
  readingId: string,
  now: Clock = monotonicNow,
): Promise<StudentReadingPage> {
  const reading = await getPublishedReading(session.class.id, readingId);
  if (!reading) return { reading: null, view: { kind: "not_found" }, timing: { source: "not_found", questionsMs: 0 } };
  const started = now();
  let view: StudentReadingView;
  if (reading.questionMode === "shared") {
    view = sharedView(await listSharedQuestions(reading.id));
  } else {
    const questions = await readStudentQuestions(reading.id, session.student.id);
    view = questions.length > 0 ? { kind: "questions", questions } : { kind: "pending", retryAfterMs: PENDING_RETRY_AFTER_MS };
  }
  const timing = {
    source: pageReadySource(view, reading.questionMode, false),
    questionsMs: elapsedMs(started, now),
  };
  return { reading, view, timing };
}
