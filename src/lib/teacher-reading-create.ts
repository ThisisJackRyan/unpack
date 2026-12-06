// A teacher's new reading, as a flow over injected dependencies, so tests
// run every failure with fakes (the action in
// src/app/teacher/classes/[id]/readings/actions.ts binds the real ones
// and runs this inside guardCreate). Validation, the class ownership
// check, the link reading (resolveReadingSource, with the teacher's link
// fetch limit), then one insert. A failure anywhere before the insert, or
// an insert that fails, writes no reading (teacher-reading-create.test.ts).
//
// The create token (create-token.ts): a create whose token is already on
// one of the class's readings opens that reading (a retry after a lost
// reply). Looked up after the class check and before the link fetch, and
// checked again inside the insert's transaction under the class lock, for
// creates racing each other (reading-insert.ts). No second reading.
// Every token hit (the lookup, the in-transaction check, the index
// backstop) compares the submitted fields with the saved reading
// (create-token-match.ts): the same create opens it; an edited one
// creates nothing and returns the form with "You already created this
// reading." and an "Open it" link to it.

import type { ReadingFormState } from "@/components/reading-form-state";
import { readingSaveFailedState, saveFailedMessage } from "./create-guard";
import { alreadyCreatedState, sameCreate, type SavedCreate } from "./create-token-match";
import { isCreateTokenConflict, parseCreateToken, READINGS_CREATE_TOKEN_INDEX } from "./create-token";
import { withDeadline } from "./deadline";
import { teacherReadingPath } from "./reading-routes";
import { resolveReadingSource, SAVE_READING_FAILED_MESSAGE, type FetchedArticle, type ReadingSourceLogFields } from "./reading-source";
import type { QuestionMode } from "./question-modes";
import type { InsertOutcome } from "./reading-insert";
import type { ReadingDraft } from "./readings";
import { safeErrorFields } from "./safe-error-fields";
import type { StripFallbackLog } from "./strip-fallback-log";
import { validateReadingForm, type ReadingFormInput } from "./validate-reading";

export const CLASS_NOT_FOUND_MESSAGE = "We couldn’t find this class.";

export type TeacherCreateDeps = {
  // getOrCreateTeacher: may redirect (signed out, not a teacher).
  requireTeacher: () => Promise<{ id: string }>;
  ownsClass: (classId: string, teacherId: string) => Promise<boolean>;
  // The class's reading with this create token, if any (a read), with the
  // fields a retry is compared on.
  findByCreateToken: (classId: string, teacherId: string, createToken: string) => Promise<SavedCreate | undefined>;
  // A write (link_fetch_attempts), so never cut by the deadline.
  recordLinkFetch: (teacherId: string) => Promise<boolean>;
  // The note at the link limit, with its retry time (a read).
  linkLimitedMessage: (teacherId: string) => Promise<string>;
  // An article over the length limit comes back trimmed (trim-article.ts).
  fetchArticle: (url: string) => Promise<FetchedArticle>;
  // The one write that makes the reading (undefined: not this teacher's
  // class, nothing inserted; existing: the create token was already on a
  // reading of the class, nothing inserted).
  insertReading: (classId: string, teacherId: string, draft: ReadingDraft) => Promise<InsertOutcome>;
  // Safe fields only.
  log: (message: string, fields: ReadingSourceLogFields) => void;
  // logStripFallback: one info line when the text is the unstripped page.
  logStripFallback: (fields: StripFallbackLog) => void;
};

// existing: the reading this create's token was already on (a retry with
// the same fields), opened as it was saved; nothing was inserted, so there is no draft and
// nothing new to write questions for (see startTeacherSetAfterCreate).
// Otherwise draft is exactly the row this create inserted (the insert's
// parameters), which the background set write uses. questionMode: the
// mode this form asked for.
export type TeacherCreateResult =
  | { state: ReadingFormState }
  | { readingId: string; questionMode: QuestionMode; existing: true }
  | { readingId: string; questionMode: QuestionMode; existing: false; draft: ReadingDraft };

export async function createTeacherReadingWith(
  classId: string,
  input: ReadingFormInput,
  preWrite: AbortSignal,
  deps: TeacherCreateDeps,
): Promise<TeacherCreateResult> {
  const result = validateReadingForm(input);
  if (!result.ok) return { state: { errors: result.errors, values: result.values } };
  const { data, values } = result;

  // Check ownership before fetching anything. Its redirects come through
  // the deadline as they are.
  const teacher = await withDeadline(deps.requireTeacher(), preWrite);
  if (!(await withDeadline(deps.ownsClass(classId, teacher.id), preWrite))) {
    return { state: { errors: { form: CLASS_NOT_FOUND_MESSAGE }, values } };
  }

  // Malformed or missing: no token, the create works as before.
  const createToken = parseCreateToken(input.createToken);
  // A token hit: the same create opens the reading already saved; an
  // edited one creates nothing and says so, keeping what was typed.
  const opened = (saved: SavedCreate): TeacherCreateResult =>
    sameCreate(data, saved, true)
      ? { readingId: saved.id, questionMode: data.questionMode, existing: true }
      : { state: alreadyCreatedState(values, teacherReadingPath(classId, saved.id)) };

  // A retry of a create that already saved: open its reading.
  if (createToken) {
    const existing = await withDeadline(deps.findByCreateToken(classId, teacher.id, createToken), preWrite);
    if (existing) return opened(existing);
  }

  // For a link, the link_fetch_attempts row is written before the fetch,
  // whatever happens next: it limits fetches, not readings.
  const resolved = await resolveReadingSource(data, {
    recordLinkFetch: () => deps.recordLinkFetch(teacher.id),
    limitedMessage: () => withDeadline(deps.linkLimitedMessage(teacher.id), preWrite),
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
  const draft: ReadingDraft = {
    ...resolved.source,
    gradeLevel: data.gradeLevel,
    questionCount: data.questionCount,
    questionMode: data.questionMode,
    createToken,
  };

  // Once, after the insert, with the reading's id when there is one.
  const noteStripFallback = (readingId?: string) => {
    if (resolved.stripFallback) deps.logStripFallback({ reason: resolved.stripFallback, path: "class", readingId });
  };

  // The first write. Not bounded: see create-guard.ts.
  let created: InsertOutcome;
  try {
    created = await deps.insertReading(classId, teacher.id, draft);
  } catch (error) {
    // The index's backstop: a create with the same token committed first.
    // Its reading is this create's reading.
    if (createToken && isCreateTokenConflict(error, READINGS_CREATE_TOKEN_INDEX)) {
      // A failed lookup here is swallowed: it falls through to the normal
      // save-failed state below, as any failed insert does.
      const existing = await deps.findByCreateToken(classId, teacher.id, createToken).catch(() => undefined);
      if (existing) {
        noteStripFallback();
        return opened(existing);
      }
    }
    deps.log("insertReading failed", safeErrorFields(error));
    noteStripFallback();
    return { state: readingSaveFailedState(values, createToken) };
  }
  noteStripFallback(created && !created.existing ? created.id : undefined);
  if (!created) return { state: { errors: { form: CLASS_NOT_FOUND_MESSAGE }, values } };
  if (created.existing) return opened(created.saved);
  return { readingId: created.id, questionMode: data.questionMode, existing: false, draft };
}
