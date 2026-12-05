import "server-only";
import { randomUUID } from "node:crypto";
import { getQuestionModel } from "./ai/client";
import { logModelError } from "./ai/errors";
import { questionErrorKind, questionErrorLogFields, writeQuestionSet } from "./ai/questions";
import type { GradeLevel } from "./grade-levels";
import type { StatementExecutor } from "./link-rate-limit";
import { neonExecutor } from "./neon-executor";
import { recordQuestionGeneration } from "./question-generation-attempts";
import {
  runSharedGeneration,
  sharedClaimOutcome,
  sharedClaimStatements,
  sharedRefreshStatement,
  sharedReleaseStatement,
  startSharedGeneration,
  type SharedGenerationError,
  type SharedStart,
  type SharedWriteResult,
} from "./shared-generation";
import { bodyMd5, saveClaimedQuestionSet } from "./shared-questions-db";
import type { ReadingRef } from "./shared-questions";
import { questionsGenerateReporter, type GenerateIntent } from "./timing-log";

// Server-only: the shared set's claim and background write against
// Postgres (see shared-generation.ts).

export function releaseSharedClaim(
  ref: ReadingRef,
  token: string,
  error: SharedGenerationError | null,
  execute: StatementExecutor = neonExecutor,
): Promise<void> {
  return execute([sharedReleaseStatement(ref, token, error)]).then(() => undefined);
}

// Claims the reading's write and counts it against the teacher's question
// limit. `requireEmpty`: a first write (Generate, or Create & generate),
// refused once the set exists; Regenerate all passes false.
export function claimSharedGeneration(
  ref: ReadingRef,
  requireEmpty: boolean,
  execute: StatementExecutor = neonExecutor,
): Promise<SharedStart> {
  return startSharedGeneration(
    {
      claim: async (token, empty) => sharedClaimOutcome(await execute(sharedClaimStatements(ref, token, empty))),
      release: (token, error) => releaseSharedClaim(ref, token, error, execute),
      record: () => recordQuestionGeneration(ref.teacherId),
      newToken: randomUUID,
    },
    requireEmpty,
  );
}

export type SharedWriteInput = { bodyText: string; gradeLevel: GradeLevel; questionCount: number };

// Writes and saves a first set for a claimed token, then releases the
// claim. It first restarts the claim's clock (and stops if the claim was
// taken over), and saves only while it still holds the token. For after(): never throws, logs safe fields only, and each write
// logs questions.generate.
export function writeClaimedSharedSet(
  ref: ReadingRef,
  token: string,
  input: SharedWriteInput,
  intent: GenerateIntent = "generate",
): Promise<SharedWriteResult> {
  return runSharedGeneration(token, {
    release: (t, error) => releaseSharedClaim(ref, t, error),
    refresh: async (t) => ((await neonExecutor([sharedRefreshStatement(ref, t)]))[0]?.length ?? 0) > 0,
    write: () =>
      writeQuestionSet(
        getQuestionModel(),
        { bodyText: input.bodyText, gradeLevel: input.gradeLevel, count: input.questionCount },
        { onReport: questionsGenerateReporter({ readingId: ref.readingId, mode: "shared", intent }) },
      ),
    save: (prompts) =>
      saveClaimedQuestionSet(
        ref,
        { bodyMd5: bodyMd5(input.bodyText), gradeLevel: input.gradeLevel, questionCount: input.questionCount },
        prompts,
        "generate",
        token,
      ),
    errorKind: questionErrorKind,
    onError: (error) =>
      logModelError("writeClaimedSharedSet: write failed", { ...questionErrorLogFields(error), readingId: ref.readingId }),
  });
}
