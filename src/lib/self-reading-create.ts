// The self-learner's new reading (/learn/new), as a flow over injected
// dependencies, so tests run every failure with fakes (the action in
// src/app/learn/new/actions.ts binds the real ones and runs this inside
// guardCreate). The teacher form's validation and link reading
// (resolveReadingSource, with the account's link fetch limit), then the
// insert under the weekly allowance.
//
// The weekly slot is the self_readings row itself (heldSlotsSql in
// self-allowance.ts), inserted and counted in ONE transaction, so a slot
// is used by a committed reading and nothing else: every failure before
// that transaction (a lookup that throws or passes the deadline, a link
// that can't be read) and a transaction that fails leave the allowance as
// it was. self-reading-create.test.ts and scripts/check-self-learner.ts
// show it.
//
// The create token (create-token.ts): a create whose token is already on
// one of the account's readings opens that reading (a retry after a lost
// reply). Looked up first, before the allowance check and the link fetch,
// so the retry neither meets the limit its first try reached nor fetches
// the link again; and checked again inside the create transaction, under
// the account lock, for creates racing each other. Either way no row is
// inserted and no slot is used. Every token hit (the lookup, the
// in-transaction check, the index backstop) compares the submitted fields
// with the saved reading (create-token-match.ts): the same create opens
// it; an edited one creates nothing (no slot, no question write) and
// returns the form with "You already created this reading." and an "Open
// it" link to it.

import type { ReadingFormState } from "@/components/reading-form-state";
import { withDeadline } from "./deadline";
import { readingSaveFailedState, saveFailedMessage } from "./create-guard";
import { alreadyCreatedState, sameCreate, type SavedCreate } from "./create-token-match";
import { readingPath } from "./reading-routes";
import { resolveReadingSource, SAVE_READING_FAILED_MESSAGE, type FetchedArticle, type ReadingSourceLogFields } from "./reading-source";
import { safeErrorFields } from "./safe-error-fields";
import type { StripFallbackLog } from "./strip-fallback-log";
import { isCreateTokenConflict, parseCreateToken, SELF_READINGS_CREATE_TOKEN_INDEX } from "./create-token";
import { createOutcomeRedirect, type CreateOutcome, type CreateRedirect, type SelfReadingDraft } from "./self-allowance";
import { validateSoloReadingForm } from "./self-reading-form";
import type { ReadingFormInput } from "./validate-reading";

export type SelfCreateDeps = {
  // requireSelfLearner: may redirect (signed out, not a self-learner).
  requireAccount: () => Promise<{ id: string }>;
  getAllowance: (accountId: string) => Promise<{ remaining: number }>;
  // The account's reading with this create token, if any (a read), with
  // the fields a retry is compared on.
  findByCreateToken: (accountId: string, createToken: string) => Promise<SavedCreate | undefined>;
  // A write (link_fetch_attempts), so never cut by the deadline.
  recordLinkFetch: (accountId: string) => Promise<boolean>;
  // The note at the link limit, with its retry time (a read).
  linkLimitedMessage: (accountId: string) => Promise<string>;
  // An article over the length limit comes back trimmed (trim-article.ts).
  fetchArticle: (url: string) => Promise<FetchedArticle>;
  // The create transaction: the insert and the slot count together.
  createSelfReading: (accountId: string, draft: SelfReadingDraft) => Promise<CreateOutcome>;
  // Safe fields only.
  log: (message: string, fields: ReadingSourceLogFields) => void;
  // logStripFallback: one info line when the text is the unstripped page.
  logStripFallback: (fields: StripFallbackLog) => void;
};

// created: set only when this create inserted the reading (status
// "created"), never for a retry that landed on an existing one, so only a
// fresh create starts its questions (startSelfQuestionsAfterCreate).
export type SelfCreateResult =
  | { state: ReadingFormState }
  | { redirect: CreateRedirect; created?: { accountId: string; readingId: string } };

// At the allowance, /learn/new itself shows the calm limit note, so the
// form goes back there (a replace, as every redirect here).
const AT_LIMIT: CreateRedirect = { path: "/learn/new", type: "replace" };

export async function createSelfReadingWith(
  input: ReadingFormInput,
  preWrite: AbortSignal,
  deps: SelfCreateDeps,
): Promise<SelfCreateResult> {
  // Its redirects come through the deadline as they are.
  const account = await withDeadline(deps.requireAccount(), preWrite);
  const result = validateSoloReadingForm(input);
  if (!result.ok) return { state: { errors: result.errors, values: result.values } };
  const { data, values } = result;
  // Malformed or missing: no token, the create works as before.
  const createToken = parseCreateToken(input.createToken);
  // A token hit: the same create opens the reading already saved; an
  // edited one creates nothing and says so, keeping what was typed.
  const opened = (saved: SavedCreate): SelfCreateResult =>
    sameCreate(data, saved, false)
      ? { redirect: createOutcomeRedirect({ status: "existing", id: saved.id, saved }) }
      : { state: alreadyCreatedState(values, readingPath("self", saved.id)) };

  // A retry of a create that already saved: open its reading.
  if (createToken) {
    const existing = await withDeadline(deps.findByCreateToken(account.id, createToken), preWrite);
    if (existing) return opened(existing);
  }

  // Before fetching anything: no link fetch for a reading that can't be
  // saved. The insert checks again under the lock.
  const { remaining } = await withDeadline(deps.getAllowance(account.id), preWrite);
  if (remaining === 0) return { redirect: AT_LIMIT };

  // For a link, the link_fetch_attempts row is written before the fetch,
  // whatever happens next: it limits fetches (each one costs us a request
  // to someone's server), not readings, so a fetch for a create that then
  // fails still counts. Pasted text writes nothing here.
  const resolved = await resolveReadingSource(data, {
    recordLinkFetch: () => deps.recordLinkFetch(account.id),
    limitedMessage: () => withDeadline(deps.linkLimitedMessage(account.id), preWrite),
    fetchArticle: (url) => deps.fetchArticle(url),
    log: (message, fields) => deps.log(message, fields),
  });
  if (!resolved.ok) {
    // The link limit couldn't be checked: a failed create, so with a token
    // it says the reading may already be saved (saveFailedMessage).
    const errors =
      resolved.errors.form === SAVE_READING_FAILED_MESSAGE ? { ...resolved.errors, form: saveFailedMessage(createToken) } : resolved.errors;
    return { state: { errors, values, suggestText: resolved.suggestText, limit: resolved.limit } };
  }

  // Once, after the insert, with the reading's id when there is one.
  const noteStripFallback = (readingId?: string) => {
    if (resolved.stripFallback) deps.logStripFallback({ reason: resolved.stripFallback, path: "self", readingId });
  };

  // The first write that uses a slot. Not bounded: see create-guard.ts.
  let outcome: CreateOutcome;
  try {
    outcome = await deps.createSelfReading(account.id, {
      ...resolved.source,
      gradeLevel: data.gradeLevel,
      questionCount: data.questionCount,
      createToken,
    });
  } catch (error) {
    // The index's backstop: a create with the same token committed first.
    // Its reading is this create's reading.
    if (createToken && isCreateTokenConflict(error, SELF_READINGS_CREATE_TOKEN_INDEX)) {
      // A failed lookup here is swallowed: it falls through to the normal
      // save-failed state below, as any failed create does.
      const existing = await deps.findByCreateToken(account.id, createToken).catch(() => undefined);
      if (existing) {
        noteStripFallback();
        return opened(existing);
      }
    }
    deps.log("createSelfReading failed", safeErrorFields(error));
    noteStripFallback();
    return { state: readingSaveFailedState(values, createToken) };
  }
  noteStripFallback(outcome.status === "created" ? outcome.id : undefined);
  if (outcome.status === "created") {
    return { redirect: createOutcomeRedirect(outcome), created: { accountId: account.id, readingId: outcome.id } };
  }
  if (outcome.status === "existing") return opened(outcome.saved);
  return { redirect: createOutcomeRedirect(outcome) };
}
