// The create token: makes a new reading's create safe to retry (both new
// reading forms: a teacher's class reading and a self-learner's reading).
// Pure, so the form, the cores and the tests share it.
//
// The problem: a create that commits but whose reply is lost (a dropped
// connection, a 504 after the commit) leaves the form showing "We couldn’t
// hear back", and a second click used to make a second reading (and, for a
// self-learner, use a second weekly slot). Now the form sends a token with
// every create, the same one for every retry from that form, and the
// reading row stores it (readings.create_token, self_readings.create_token,
// each unique per owner where set). A create whose token is already on one
// of the owner's readings lands on that reading: nothing is inserted and
// no slot is used.
//
// - The form makes the token (crypto.randomUUID) on its first submit and
//   keeps it for the life of the form, so retries and double clicks share
//   it; a new form (after a create opened its reading, or a fresh visit to
//   the new reading page) makes a new one. Without JavaScript, or where
//   randomUUID isn't available, no token is sent: a create without one
//   works exactly as before (no idempotency).
// - Owner scope: the self-learner's account (the weekly allowance's scope),
//   and the class for a teacher's reading (the scope the insert is checked
//   and locked in; a teacher's readings have no weekly slot). The same
//   token for another account or class is a different create.
// - A malformed token (not a UUID) is treated as missing: the create runs
//   as before, without idempotency. Only a tampered or broken client can
//   send one, and refusing would lose the create for no gain; it can't be
//   stored anyway (the column is uuid).
// - Same token, different content (the user edited the form after a lost
//   reply): the first create wins and nothing new is made (no row, no
//   slot, no question write); the form says "You already created this
//   reading." with an "Open it" link to it, keeping what was typed. An
//   identical retry opens the reading. See create-token-match.ts.
// - A failed create that sent a token says "Your reading may already be
//   saved. Check your readings before you try again." (create-guard.ts,
//   reading-form-fallback.ts).
// - The reading was deleted (a teacher's delete; a self-learner can't
//   delete one): the token goes with the row, so a retry creates a new
//   reading. The teacher deleted it, so a create is what they now asked for.
// - The token is a random value, not personal data, and is never logged
//   (no log line includes it; see docs/privacy.md).

import { isUniqueViolation } from "./pg-errors";

// The hidden form field, added by the reading form on submit.
export const CREATE_TOKEN_FIELD = "createToken";

// The partial unique indexes (drizzle/0012_create_tokens.sql). A unique
// violation on one of them means a concurrent create with the same token
// committed first.
export const READINGS_CREATE_TOKEN_INDEX = "readings_class_create_token_unique";
export const SELF_READINGS_CREATE_TOKEN_INDEX = "self_readings_account_create_token_unique";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The token as stored (lowercase, as Postgres prints a uuid), or null
// when missing or malformed (see the top of this file).
export function parseCreateToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim();
  return UUID_RE.test(token) ? token.toLowerCase() : null;
}

// Whether a failed create was a concurrent create with the same token
// winning the race (the index as the backstop): the create then lands on
// that reading.
export function isCreateTokenConflict(error: unknown, index: string): boolean {
  return isUniqueViolation(error, index);
}

// The browser's token maker: randomUUID where the browser has it (secure
// contexts: https and localhost), else none (the create works as before).
export function newCreateToken(
  source: { randomUUID?: () => string } | undefined = globalThis.crypto,
): string | null {
  try {
    return parseCreateToken(source?.randomUUID?.());
  } catch {
    return null;
  }
}

// One form's token: made on the first submit (in the browser, never during
// render, so the server's HTML and the hydrated form agree), then the same
// for every submit from that form: retries after a lost reply, a second
// click, a submit after a validation error. The form keeps one holder for
// its life; a new form (the next new reading) gets a new holder and token.
export type CreateTokenHolder = { token: () => string | null };

export function createTokenHolder(make: () => string | null = newCreateToken): CreateTokenHolder {
  let token: string | null | undefined;
  return {
    token: () => {
      if (token === undefined) token = make();
      return token;
    },
  };
}

// The create action as the form calls it: the holder's token added to the
// form data (none if the browser can't make one: the create then works as
// before).
export function withCreateToken<S>(
  action: (state: S, formData: FormData) => Promise<S>,
  holder: CreateTokenHolder,
): (state: S, formData: FormData) => Promise<S> {
  return (state, formData) => {
    const token = holder.token();
    if (token) formData.set(CREATE_TOKEN_FIELD, token);
    return action(state, formData);
  };
}
