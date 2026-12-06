// The two pages of a reading, for class students (/c/r/...) and
// self-learners (/learn/r/...): page 1 is the passage, page 2 its
// questions (answers, results, tries, the note to the teacher). Type
// imports only, so links anywhere can use it.

import type { StudentReadingStatus } from "./reading-progress";
import type { SelfReadingResult } from "./self-history";

export type ReadingSurface = "class" | "self";

const BASE: Record<ReadingSurface, string> = { class: "/c/r", self: "/learn/r" };

// Each surface's home, where page 2's "Back to my readings" goes.
const HOME: Record<ReadingSurface, string> = { class: "/c", self: "/learn" };

export function readingsHomePath(surface: ReadingSurface): string {
  return HOME[surface];
}

// Page 1: the passage.
export function readingPath(surface: ReadingSurface, readingId: string): string {
  return `${BASE[surface]}/${readingId}`;
}

// Page 2: the questions.
export function questionsPath(surface: ReadingSurface, readingId: string): string {
  return `${readingPath(surface, readingId)}/questions`;
}

// Where the class home's card opens a reading: the passage until the
// first try, then the questions page (the last try's tips, the result, the
// note), which links back to the passage.
export function classReadingHref(readingId: string, status: StudentReadingStatus): string {
  return status === "not_started" ? readingPath("class", readingId) : questionsPath("class", readingId);
}

// The same for a self-learner's history: a finished reading opens its
// result; one still in progress opens the passage.
export function selfReadingHref(readingId: string, result: SelfReadingResult): string {
  return result === "in_progress" ? readingPath("self", readingId) : questionsPath("self", readingId);
}

// A teacher's reading page in a class (where a teacher's create opens).
export function teacherReadingPath(classId: string, readingId: string): string {
  return `/teacher/classes/${classId}/readings/${readingId}`;
}
