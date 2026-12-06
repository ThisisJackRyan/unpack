"use server";

import { redirect, unstable_rethrow } from "next/navigation";
import { after } from "next/server";
import type { ReadingFormState } from "@/components/reading-form-state";
import { requireSelfLearner } from "@/lib/account";
import { guardCreate, readingSaveFailedState } from "@/lib/create-guard";
import { parseCreateToken } from "@/lib/create-token";
import { fetchArticle } from "@/lib/fetch-article";
import { linkFetchRetryAt, recordLinkFetchAttempt } from "@/lib/link-fetch-attempts";
import { LINK_FETCH_LIMITED_MESSAGE } from "@/lib/link-rate-limit";
import { withRetryAt } from "@/lib/local-time";
import { requestRetryClock } from "@/lib/request-time-zone";
import { startSelfQuestionsAfterCreate } from "@/lib/create-then-generate";
import { createSelfReadingWith } from "@/lib/self-reading-create";
import { safeErrorFields } from "@/lib/safe-error-fields";
import { createSelfReading, ensureSelfQuestions, findSelfReadingByToken, getAllowance } from "@/lib/self-readings";
import { logStripFallback } from "@/lib/strip-fallback-log";
import { readingFormInput, readingFormValues } from "@/lib/validate-reading";

// Starts a self-learner reading (see createSelfReadingWith for the steps).
// Its questions start writing right after this answers (after()), while
// the reader reads the passage. Never throws,
// except Next's redirects: every other failure, a lookup past
// PRE_WRITE_DEADLINE_MS included, is SAVE_READING_FAILED_MESSAGE in the
// form, with everything typed still there (see create-guard.ts).
export async function createSelfReadingAction(_prev: ReadingFormState, formData: FormData): Promise<ReadingFormState> {
  const input = readingFormInput(formData);
  const result = await guardCreate(
    (preWrite) =>
      createSelfReadingWith(input, preWrite, {
        requireAccount: requireSelfLearner,
        getAllowance: (accountId) => getAllowance(accountId),
        findByCreateToken: (accountId, createToken) => findSelfReadingByToken(accountId, createToken),
        recordLinkFetch: (accountId) => recordLinkFetchAttempt(accountId),
        linkLimitedMessage: async (accountId) =>
          withRetryAt(LINK_FETCH_LIMITED_MESSAGE, await linkFetchRetryAt(accountId), await requestRetryClock()),
        fetchArticle: (url) => fetchArticle(url),
        createSelfReading: (accountId, draft) => createSelfReading(accountId, draft),
        log: (message, fields) => console.error(`createSelfReadingAction: ${message}`, fields),
        logStripFallback: (fields) => logStripFallback(fields),
      }),
    () => ({ state: readingSaveFailedState(readingFormValues(input), parseCreateToken(input.createToken)) }),
    {
      // requireSelfLearner's redirects are errors Next must handle.
      rethrow: unstable_rethrow,
      onError: (error) => console.error("createSelfReadingAction: create failed", safeErrorFields(error)),
    },
  );
  if ("state" in result) return result.state;
  // Starts the questions after the redirect is sent, through the same
  // idempotent entry the reading pages use (ensureSelfQuestionsWith), and
  // only when this create inserted the reading: a create-token retry that
  // landed on an existing reading starts nothing (result.created is unset;
  // see startSelfQuestionsAfterCreate). Safe fields only.
  startSelfQuestionsAfterCreate(result.created, {
    ensureQuestions: (accountId, readingId) => ensureSelfQuestions(accountId, readingId),
    schedule: (task) => after(task),
    logFailed: (fields) => console.error("createSelfReadingAction: background questions failed", fields),
  });
  // Always a replace (createOutcomeRedirect): Back from the new reading
  // goes to /learn, not to the filled-in form.
  const next = result.redirect;
  redirect(next.path, next.type);
}
