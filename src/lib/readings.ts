import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Class, Reading } from "@/db/schema";
import { isUuid } from "./classes";
import { savedCreateFromRow, type SavedCreate } from "./create-token-match";
import type { StatementExecutor } from "./link-rate-limit";
import { neonExecutor } from "./neon-executor";
import {
  classCapBadges,
  classCapsStatement,
  raiseReadingCapWith,
  readingCapFromRows,
  readingCapStatement,
  type CapBadge,
  type RaiseCapResult,
  type ReadingCap,
} from "./reading-cap";
import { deleteReadingWith, type DeleteReadingResult } from "./reading-delete";
import { insertOutcome, insertReadingStatements, readingByTokenStatement, type InsertOutcome } from "./reading-insert";
import { editApplied, editReadingStatements } from "./shared-questions";
import type { ReadingSettings } from "./validate-reading";

// Server-only reading queries. Every one is scoped to the owning teacher in
// the same statement: a reading counts only if its class belongs to them.

export type ReadingDraft = ReadingSettings & {
  title: string;
  bodyText: string;
  sourceUrl: string | null;
  // A linked article cut to the length limit (see trim-article.ts).
  bodyTrimmed: boolean;
  // The form's create token (create-token.ts), already parsed; null or
  // absent: no token, the insert works as it always did.
  createToken?: string | null;
};

export type ReadingListItem = Pick<
  Reading,
  "id" | "title" | "status" | "questionCount" | "questionMode" | "createdAt"
>;

export type ReadingWithClass = {
  reading: Reading;
  class: Pick<Class, "id" | "name" | "gradeLevel">;
};

// The class's readings, newest first. Empty when the class isn't theirs.
export function listReadings(
  classId: string,
  teacherId: string,
): Promise<ReadingListItem[]> {
  if (!isUuid(classId)) return Promise.resolve([]);
  return db
    .select({
      id: schema.readings.id,
      title: schema.readings.title,
      status: schema.readings.status,
      questionCount: schema.readings.questionCount,
      questionMode: schema.readings.questionMode,
      createdAt: schema.readings.createdAt,
    })
    .from(schema.readings)
    .innerJoin(schema.classes, eq(schema.classes.id, schema.readings.classId))
    .where(
      and(
        eq(schema.readings.classId, classId),
        eq(schema.classes.teacherId, teacherId),
      ),
    )
    .orderBy(desc(schema.readings.createdAt), desc(schema.readings.id));
}

// The reading and its class, only if the reading is in that class and the
// class belongs to the teacher. Malformed ids return undefined.
export async function getReadingForTeacher(
  classId: string,
  readingId: string,
  teacherId: string,
): Promise<ReadingWithClass | undefined> {
  if (!isUuid(classId) || !isUuid(readingId)) return undefined;
  const [row] = await db
    .select({
      reading: schema.readings,
      class: {
        id: schema.classes.id,
        name: schema.classes.name,
        gradeLevel: schema.classes.gradeLevel,
      },
    })
    .from(schema.readings)
    .innerJoin(schema.classes, eq(schema.classes.id, schema.readings.classId))
    .where(
      and(
        eq(schema.readings.id, readingId),
        eq(schema.readings.classId, classId),
        eq(schema.classes.teacherId, teacherId),
      ),
    )
    .limit(1);
  return row;
}

// Adds a draft reading to the class if the class belongs to the teacher.
// Returns undefined when it doesn't (nothing is inserted). With a create
// token already on one of the class's readings, returns that reading
// (existing: true) and inserts nothing (see reading-insert.ts).
export async function insertReading(
  classId: string,
  teacherId: string,
  draft: ReadingDraft,
  execute: StatementExecutor = neonExecutor,
): Promise<InsertOutcome> {
  if (!isUuid(classId)) return undefined;
  return insertOutcome(await execute(insertReadingStatements(classId, teacherId, draft)));
}

// The class's reading with this create token (create-token.ts), if the
// class is the teacher's: a read, before any link fetch, so a retry after
// a lost reply opens its reading without fetching the link again. With
// the saved fields, so an edited retry is told apart (create-token-match.ts).
export async function findReadingByToken(
  classId: string,
  teacherId: string,
  createToken: string,
  execute: StatementExecutor = neonExecutor,
): Promise<SavedCreate | undefined> {
  if (!isUuid(classId)) return undefined;
  const [rows = []] = await execute([readingByTokenStatement(classId, teacherId, createToken)]);
  return rows[0] ? savedCreateFromRow(rows[0]) : undefined;
}

// Saves the edit page: any change to a draft (clearing its shared
// questions if they no longer fit), or a title-only change to a published
// reading (see editReadingStatements). Returns false (and changes nothing)
// when the reading isn't the teacher's or isn't in that class, or when it
// is published and anything but the title changed.
export async function saveReadingEdit(
  classId: string,
  readingId: string,
  teacherId: string,
  edit: Omit<ReadingDraft, "sourceUrl" | "bodyTrimmed">,
  execute: StatementExecutor = neonExecutor,
): Promise<boolean> {
  if (!isUuid(classId) || !isUuid(readingId)) return false;
  return editApplied(await execute(editReadingStatements({ classId, readingId, teacherId }, edit)));
}

// Deletes the reading and everything under it, ownership checked in the
// statement (see reading-delete.ts). A malformed id is "not_found".
export async function deleteReading(
  classId: string,
  teacherId: string,
  readingId: string,
  execute: StatementExecutor = neonExecutor,
): Promise<DeleteReadingResult> {
  if (!isUuid(classId) || !isUuid(readingId)) return { status: "not_found" };
  return deleteReadingWith(classId, teacherId, readingId, execute);
}

// The one-time student set cap raise (see reading-cap.ts).
export async function raiseReadingCap(
  classId: string,
  teacherId: string,
  readingId: string,
  execute: StatementExecutor = neonExecutor,
): Promise<RaiseCapResult> {
  if (!isUuid(classId) || !isUuid(readingId)) return { status: "not_found" };
  return raiseReadingCapWith(classId, teacherId, readingId, execute);
}

// The class page's cap badges: one grouped count over the class's
// published per-student readings, scoped to the owner.
export async function getClassCapBadges(
  classId: string,
  teacherId: string,
  execute: StatementExecutor = neonExecutor,
): Promise<Map<string, CapBadge>> {
  if (!isUuid(classId)) return new Map();
  return classCapBadges(await execute([classCapsStatement(classId, teacherId)]));
}

// How full a reading is, for its teacher. Undefined when it isn't theirs.
export async function getReadingCap(
  classId: string,
  teacherId: string,
  readingId: string,
  execute: StatementExecutor = neonExecutor,
): Promise<ReadingCap | undefined> {
  if (!isUuid(classId) || !isUuid(readingId)) return undefined;
  return readingCapFromRows(await execute([readingCapStatement(classId, teacherId, readingId)]));
}
