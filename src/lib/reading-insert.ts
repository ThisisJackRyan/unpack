// A teacher's new reading insert, as statements (readings.ts runs them),
// so tests can check them without a database. Pure: SQL text only.
//
// One READ COMMITTED transaction:
// 1. Lock the class row, only if it is the teacher's (FOR NO KEY UPDATE:
//    creates in one class queue up here for a few milliseconds; students
//    joining, whose foreign key check takes KEY SHARE, don't wait).
// 2. Insert the draft only if the class is the teacher's and no reading
//    of the class already has this create token (create-token.ts). Under
//    the lock, so a concurrent create with the same token waits and then
//    sees the first one's reading (a fresh snapshot after the lock wait).
//    ON CONFLICT DO NOTHING on the partial unique index is the backstop.
// 3. The class's reading with this token (none without one), in a later
//    statement, so a fresh snapshot that sees a reading committed while
//    this one waited.
//
// Scope: the class. A teacher's readings have no weekly slot; the class
// is what the insert is checked and locked in, and readings belong to a
// class (there is no teacher column to index on). The new reading form
// is one class's page, so its token never goes to another class.
//
// Without a token, steps 2 and 3 are exactly the old insert and nothing.

import { savedCreateFromRow, type SavedCreate } from "./create-token-match";
import type { ReadingDraft } from "./readings";
import type { Statement } from "./link-rate-limit";

export function insertReadingStatements(classId: string, teacherId: string, draft: ReadingDraft): Statement[] {
  const createToken = draft.createToken ?? null;
  return [
    {
      text: "select id from classes where id = $1::uuid and teacher_id = $2::uuid for no key update",
      params: [classId, teacherId],
    },
    {
      text: `insert into readings
  (class_id, title, source_url, body_text, body_trimmed, grade_level, question_count, question_mode, status, create_token)
select c.id, $3::text, $4::text, $5::text, $6::boolean, $7::grade_level, $8::int, $9::question_mode, 'draft', $10::uuid
from classes c
where c.id = $1::uuid and c.teacher_id = $2::uuid
  and ($10::uuid is null or not exists (
    select 1 from readings r where r.class_id = c.id and r.create_token = $10::uuid))
on conflict (class_id, create_token) where create_token is not null do nothing
returning id`,
      params: [
        classId,
        teacherId,
        draft.title,
        draft.sourceUrl,
        draft.bodyText,
        draft.bodyTrimmed,
        draft.gradeLevel,
        draft.questionCount,
        draft.questionMode,
        createToken,
      ],
    },
    readingByTokenStatement(classId, teacherId, createToken),
  ];
}

// The class's reading with this create token, only if the class is the
// teacher's: no rows for another class's or teacher's, or for no token.
// With the fields a retry is compared on (create-token-match.ts): the
// text only for pasted text, never a linked article's.
export function readingByTokenStatement(classId: string, teacherId: string, createToken: string | null): Statement {
  return {
    text: `select r.id, r.title, r.source_url,
  case when r.source_url is null then r.body_text end as body_text,
  r.grade_level, r.question_count, r.question_mode
from readings r
join classes c on c.id = r.class_id
where r.class_id = $1::uuid and c.teacher_id = $2::uuid and r.create_token = $3::uuid`,
    params: [classId, teacherId, createToken],
  };
}

// created: this insert made it. existing: the token was already on a
// reading of the class (nothing inserted), with its saved fields to
// compare. Undefined: not the teacher's class (nothing inserted).
export type InsertOutcome = { id: string; existing: false } | { id: string; existing: true; saved: SavedCreate } | undefined;

export function insertOutcome(results: Record<string, unknown>[][]): InsertOutcome {
  const inserted = results[1]?.[0];
  if (inserted) return { id: String(inserted.id), existing: false };
  const existing = results[2]?.[0];
  if (existing) return { id: String(existing.id), existing: true, saved: savedCreateFromRow(existing) };
  return undefined;
}
