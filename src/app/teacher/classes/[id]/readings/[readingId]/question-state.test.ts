import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PUBLISH_NEEDS_QUESTIONS_MESSAGE, PUBLISH_WHILE_WRITING_MESSAGE } from "@/lib/shared-questions";
import { PUBLISH_READY_HINT, publishGate, shouldAutoGenerate } from "./question-state";

const base = { flag: "1", status: "draft", mode: "shared", questionCount: 0 } as const;

test("Create & generate starts writing only for a shared draft with no questions", () => {
  assert.equal(shouldAutoGenerate(base), true);
  assert.equal(shouldAutoGenerate({ ...base, flag: undefined }), false);
  assert.equal(shouldAutoGenerate({ ...base, flag: "0" }), false);
  assert.equal(shouldAutoGenerate({ ...base, flag: ["1", "1"] }), false);
  assert.equal(shouldAutoGenerate({ ...base, status: "published" }), false);
  assert.equal(shouldAutoGenerate({ ...base, mode: "per_student" }), false);
  // A reload after the set was written must not write another.
  assert.equal(shouldAutoGenerate({ ...base, questionCount: 3 }), false);
});

const gate = { mode: "shared", questionCount: 3, questions: 3, writing: false } as const;

test("Publish is ready with the whole shared set and nothing being written", () => {
  assert.deepEqual(publishGate(gate), { canPublish: true, hint: PUBLISH_READY_HINT });
});

test("Publish waits while questions are being written, and says why", () => {
  // The background write from Create & generate: no set yet.
  assert.deepEqual(publishGate({ ...gate, questions: 0, writing: true }), {
    canPublish: false,
    hint: PUBLISH_WHILE_WRITING_MESSAGE,
  });
  // Regenerate all (here or in another tab) over a full set.
  assert.deepEqual(publishGate({ ...gate, writing: true }), { canPublish: false, hint: PUBLISH_WHILE_WRITING_MESSAGE });
});

test("Publish needs the questions first when nothing is writing them", () => {
  assert.deepEqual(publishGate({ ...gate, questions: 0 }), { canPublish: false, hint: PUBLISH_NEEDS_QUESTIONS_MESSAGE });
});

test("a per-student reading has no set to wait for", () => {
  assert.deepEqual(publishGate({ ...gate, mode: "per_student", questions: 0, writing: true }), {
    canPublish: true,
    hint: PUBLISH_READY_HINT,
  });
});

test("the panel wires the gate: background writes count, and the button and hint follow it", () => {
  const panel = readFileSync(new URL("./questions-panel.tsx", import.meta.url), "utf8");
  assert.match(panel, /writing: busy\("generate"\) \|\| busy\("regenerate_all"\) \|\| busy\("regenerate_one"\) \|\| writingInBackground !== null/);
  assert.match(panel, /disabled=\{pending \|\| !canPublish\}/);
  assert.match(panel, /<p id="publish-hint"[^>]*>\s*\{publishHint\}/);
  assert.match(panel, /describedBy="publish-hint"/);
});

test("no em dashes in the publish copy", () => {
  for (const text of [PUBLISH_READY_HINT, PUBLISH_WHILE_WRITING_MESSAGE, PUBLISH_NEEDS_QUESTIONS_MESSAGE]) {
    assert.doesNotMatch(text, /\u2014/);
  }
});
