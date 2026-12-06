import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  initialSoloGradeLevel,
  lastGradeLevelStatement,
  newSoloReadingValues,
  SOLO_GRADE_REQUIRED_MESSAGE,
  validateSoloReadingForm,
} from "./self-reading-form";

const BASE = {
  source: "text",
  url: "",
  title: "The fox",
  bodyText: "The fox ran. ".repeat(30),
  gradeLevel: "6",
  questionCount: "3",
};

describe("validateSoloReadingForm", () => {
  it("accepts text with a reading level", () => {
    const result = validateSoloReadingForm(BASE);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.gradeLevel, "6");
      assert.equal(result.data.questionCount, 3);
    }
  });

  it("requires a reading level (no class grade to fall back on)", () => {
    const result = validateSoloReadingForm({ ...BASE, gradeLevel: "" });
    assert.deepEqual(result.ok ? null : result.errors, { gradeLevel: SOLO_GRADE_REQUIRED_MESSAGE });
  });

  it("keeps the shared form's rules (bad level, short text, missing link)", () => {
    const bad = validateSoloReadingForm({ ...BASE, gradeLevel: "13", bodyText: "short" });
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.errors.gradeLevel, "Choose a grade level.");
      assert.match(bad.errors.bodyText ?? "", /too short/);
    }
    const link = validateSoloReadingForm({ ...BASE, source: "link", url: "" });
    assert.equal(!link.ok && link.errors.url, "Paste a link to the reading.");
  });

  it("never reports a question mode error (it isn't on this form)", () => {
    const result = validateSoloReadingForm({ ...BASE, gradeLevel: "" });
    assert.equal(!result.ok && result.errors.questionMode, undefined);
  });
});

describe("the remembered reading level", () => {
  const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";

  it("reads only the account's newest reading, with the id as a parameter", () => {
    const statement = lastGradeLevelStatement(ACCOUNT);
    assert.match(statement.text, /from self_readings where account_id = \$1::uuid/);
    assert.match(statement.text, /order by created_at desc, id desc limit 1$/);
    assert.deepEqual(statement.params, [ACCOUNT]);
    assert.equal(statement.text.includes(ACCOUNT), false);
  });

  it("is empty on a first reading, so the level stays a required choice", () => {
    assert.equal(initialSoloGradeLevel([]), "");
    assert.equal(initialSoloGradeLevel(undefined), "");
    const values = newSoloReadingValues(initialSoloGradeLevel([]));
    assert.equal(values.gradeLevel, "");
    const submitted = validateSoloReadingForm({ ...BASE, gradeLevel: values.gradeLevel });
    assert.deepEqual(submitted.ok ? null : submitted.errors, { gradeLevel: SOLO_GRADE_REQUIRED_MESSAGE });
  });

  it("preselects the last reading's level afterwards", () => {
    assert.equal(initialSoloGradeLevel([{ grade_level: "4" }]), "4");
    assert.equal(initialSoloGradeLevel([{ grade_level: "adult" }]), "adult");
    assert.equal(initialSoloGradeLevel([{ grade_level: "K" }]), "K");
    const values = newSoloReadingValues(initialSoloGradeLevel([{ grade_level: "4" }]));
    assert.deepEqual(values, {
      source: "link",
      url: "",
      title: "",
      bodyText: "",
      gradeLevel: "4",
      questionCount: "3",
      questionMode: "shared",
    });
  });

  it("can still be changed: another level validates as the new choice", () => {
    const values = newSoloReadingValues("4");
    const result = validateSoloReadingForm({ ...BASE, gradeLevel: "9", questionCount: values.questionCount });
    assert.equal(result.ok && result.data.gradeLevel, "9");
  });

  it("ignores anything that isn't a grade level", () => {
    assert.equal(initialSoloGradeLevel([{ grade_level: "13" }]), "");
    assert.equal(initialSoloGradeLevel([{ grade_level: null }]), "");
    assert.equal(initialSoloGradeLevel([{}]), "");
  });
});
