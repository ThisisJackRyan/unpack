// Same create token, same create? (create-token.ts). A create whose token
// is already on one of the owner's readings is either a retry of that
// create (a lost reply, a second click) or the same form edited after a
// lost reply. A retry opens the reading already saved, as before. An edit
// creates nothing (no second reading, no slot, no question write) and the
// form says "You already created this reading." with an "Open it" link to
// it, keeping what was typed. Pure, so the flows and the tests share it.
//
// What is compared: the fields the form submits that the reading row
// keeps, normalized as the create's validation normalizes them (so an
// identical retry always compares equal):
// - the source: pasted text (saved with no source URL) or a link;
// - pasted text: the title and the text (normalizeTitle, normalizeBodyText,
//   exactly what the first create saved);
// - a link: the link as submitted and parsed (parseSourceUrl) against the
//   saved source URL, never the fetched text, and the title only when one
//   was typed (left blank, the first create saved the page's title);
// - the grade level (null: the class grade), the question count, and for
//   a teacher the question mode. A self-learner's form has no mode.
// Not compared: a teacher's "Save draft" or "Create & generate" (a button,
// not a field the reading keeps). Known limit: the saved source URL is
// where the text came from after any redirects, so a retry of a link that
// redirected compares as edited (it still creates nothing, and "Open it"
// goes to the reading).

import type { ReadingFormState } from "@/components/reading-form-state";
import { CREATE_TOKEN_EDITED_MESSAGE } from "@/components/reading-form-state";
import { normalizeTitle, parseSourceUrl, type ReadingFormData, type ReadingFormValues } from "./validate-reading";

// The saved reading's fields as the token lookups return them
// (readingByTokenStatement, selfReadingByTokenStatement). bodyText is only
// read for pasted text (null for a link: it is never compared).
export type SavedCreate = {
  id: string;
  title: string;
  sourceUrl: string | null;
  bodyText: string | null;
  gradeLevel: string | null;
  questionCount: number;
  // A teacher's reading only.
  questionMode?: string;
};

// A token lookup's row (snake_case columns, as selected).
export function savedCreateFromRow(row: Record<string, unknown>): SavedCreate {
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const mode = text(row.question_mode);
  return {
    id: String(row.id),
    title: text(row.title) ?? "",
    sourceUrl: text(row.source_url),
    bodyText: text(row.body_text),
    gradeLevel: text(row.grade_level),
    questionCount: Number(row.question_count),
    ...(mode === null ? {} : { questionMode: mode }),
  };
}

// Whether the submitted create (validated) is the one already saved.
// compareMode: a teacher's create (a self-learner's form has no mode).
export function sameCreate(data: ReadingFormData, saved: SavedCreate, compareMode: boolean): boolean {
  if (data.gradeLevel !== saved.gradeLevel) return false;
  if (data.questionCount !== saved.questionCount) return false;
  if (compareMode && data.questionMode !== saved.questionMode) return false;
  if (data.source === "text") {
    return saved.sourceUrl === null && data.title === saved.title && data.bodyText === saved.bodyText;
  }
  if (saved.sourceUrl === null) return false;
  if (data.url !== (parseSourceUrl(saved.sourceUrl) ?? saved.sourceUrl)) return false;
  const typed = normalizeTitle(data.title);
  return !typed || typed === saved.title;
}

// The form's state for an edited retry: nothing created, the message with
// an "Open it" link to the reading already saved, and what was typed.
export function alreadyCreatedState(values: ReadingFormValues, openHref: string): ReadingFormState {
  return { errors: { form: CREATE_TOKEN_EDITED_MESSAGE }, values, openHref };
}
