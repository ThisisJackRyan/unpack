// Validation for the self-learner's new reading form: the teacher's form
// rules (validateReadingForm: link or text, title, text length, question
// count), plus a reading level that must be chosen (there is no class
// grade to fall back on). Question mode doesn't apply: a self-learner's
// questions are always their own. Pure, safe to import from client code.

import { isGradeLevel, type GradeLevel } from "./grade-levels";
import type { Statement } from "./link-rate-limit";
import {
  QUESTION_COUNT_DEFAULT,
  validateReadingForm,
  type ReadingFormData,
  type ReadingFormErrors,
  type ReadingFormValues,
} from "./validate-reading";

export const SOLO_GRADE_REQUIRED_MESSAGE = "Choose a reading level.";

export type SoloReadingFormValidation =
  | { ok: true; data: ReadingFormData & { gradeLevel: GradeLevel }; values: ReadingFormValues }
  | { ok: false; errors: ReadingFormErrors; values: ReadingFormValues };

export function validateSoloReadingForm(input: {
  source: unknown;
  url: unknown;
  title: unknown;
  bodyText: unknown;
  gradeLevel: unknown;
  questionCount: unknown;
}): SoloReadingFormValidation {
  // "shared" only to satisfy the shared validator; it isn't stored.
  const result = validateReadingForm({ ...input, questionMode: "shared" });
  const errors: ReadingFormErrors = result.ok ? {} : { ...result.errors };
  if (!errors.gradeLevel && result.values.gradeLevel === "") errors.gradeLevel = SOLO_GRADE_REQUIRED_MESSAGE;
  if (!result.ok || Object.keys(errors).length > 0 || result.data.gradeLevel === null) {
    return { ok: false, errors, values: result.values };
  }
  return { ok: true, data: { ...result.data, gradeLevel: result.data.gradeLevel }, values: result.values };
}

// The level picked on the account's newest reading, to preselect on the
// next one (the server reads it, see getLastGradeLevel). Scoped to the
// account in the SQL; uses self_readings_account_id_created_at_idx.
export function lastGradeLevelStatement(accountId: string): Statement {
  return {
    text: `select grade_level from self_readings where account_id = $1::uuid order by created_at desc, id desc limit 1`,
    params: [accountId],
  };
}

// The form's starting reading level: the last reading's level, or "" (no
// choice yet, so the field stays required) on a first reading or anything
// unexpected.
export function initialSoloGradeLevel(rows: Record<string, unknown>[] | undefined): GradeLevel | "" {
  const level = rows?.[0]?.grade_level;
  return isGradeLevel(level) ? level : "";
}

export const SOLO_GRADE_HINT = "Questions are written for this level.";
export const SOLO_GRADE_REMEMBERED_HINT = "Questions are written for this level. It starts at the one you used last time.";

// /learn/new's starting values: link source, the default count, and the
// reading level from initialSoloGradeLevel.
export function newSoloReadingValues(gradeLevel: GradeLevel | ""): ReadingFormValues {
  return {
    source: "link",
    url: "",
    title: "",
    bodyText: "",
    gradeLevel,
    questionCount: String(QUESTION_COUNT_DEFAULT),
    questionMode: "shared",
  };
}
