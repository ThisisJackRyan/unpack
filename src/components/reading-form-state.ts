// Shared by the reading actions (teacher and self-learner) and the reading
// form. Kept out of the actions because a "use server" file may only export
// async functions.
import type {
  ReadingFormErrors,
  ReadingFormValues,
} from "@/lib/validate-reading";

export {
  BODY_TEXT_MAX_LENGTH,
  BODY_TEXT_MIN_LENGTH,
  BODY_TEXT_TOO_LONG_MESSAGE,
  normalizeBodyText,
  QUESTION_COUNT_DEFAULT,
  QUESTION_COUNT_MAX,
  QUESTION_COUNT_MIN,
  READING_TITLE_MAX_LENGTH,
  SOURCE_URL_MAX_LENGTH,
} from "@/lib/validate-reading";
export type { ReadingFormValues } from "@/lib/validate-reading";

export type ReadingFormState = {
  errors?: ReadingFormErrors & { form?: string };
  values?: ReadingFormValues;
  // Set when a link couldn't be read: the form shows this after the link
  // error as a control that switches to "Paste text".
  suggestText?: string;
  // At the link limit: an amber note with the retry time.
  limit?: string;
  // With CREATE_TOKEN_EDITED_MESSAGE: the reading already saved with this
  // form's create token, shown as an "Open it" link after the message.
  openHref?: string;
};

// The new reading forms' message for a create that got no answer (the
// connection dropped, a 504, a sign-in that lapsed): the reading may or may
// not have been saved. The form makes "Check your readings" a link to the
// readings list (see noReplyParts in reading-form-fallback.ts).
export const CREATE_NO_REPLY_MESSAGE =
  "We couldn’t hear back. Your reading may have saved anyway. What you typed is still here. Check your readings before you try again.";

// A create that failed (the server's save-failed state, or no reply at
// all) when the form sent a create token: an earlier try with that token,
// or this one, may have saved the reading, and the token makes trying
// again safe. "Check your readings" is a link to the list, as above.
// Without a token the old messages stay as they were.
export const CREATE_MAY_BE_SAVED_MESSAGE =
  "Your reading may already be saved. Check your readings before you try again.";

// The same create token as a reading already saved, but with different
// fields (edited after a lost reply): nothing is created, and the form
// shows this with an "Open it" link to that reading (openHref).
export const CREATE_TOKEN_EDITED_MESSAGE = "You already created this reading.";
export const OPEN_IT_LINK_TEXT = "Open it";
