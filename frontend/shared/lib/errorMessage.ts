// shared/lib/errorMessage.ts
//
// One place to turn a caught error into display text, replacing the ~4
// byte-identical `parseApiError` copies (crudPanels.tsx, OrgUnitsPanel.tsx,
// UsersManagementPanel.tsx, WorkflowDefinitionsPanel.tsx) and the ~8 ad hoc
// inline variants (`(err as Error)?.message ?? '...'`, `err?.message || '...'`)
// scattered across app/ and features/ — none of which knew about ApiError's
// `code`/`details`/`isNetworkError`, because apiClient.ts used to discard all
// three before any of this code ran.
import { ApiError } from './apiClient';
import { licenseWording } from './license';

/** "firstName" -> "First name", "documentTypeCode" -> "Document type code". */
function fieldLabel(field: string): string {
  const words = field.replace(/\.\d+(?=\.|$)/g, '').split('.').pop() ?? field;
  const spaced = words.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Zod's default wording, in a sentence a person reads: "Title can be at most 255 characters." */
function fieldSentence(field: string, raw: string): string {
  const label = fieldLabel(field);
  // zod 3 wording ("String must contain at most 255 character(s)") and zod 4 wording ("Too big: expected string to have <=255 characters"): the backend moved from
  // one to the other, and an older server in the field may still answer with the first.
  const most = /(?:String|Array) must contain at most (\d+) (character|element)\(s\)/i.exec(raw) ?? /Too big: expected (string|array) to have <=(\d+) (characters|items)/i.exec(raw);
  if (most) {
    const n = most.length === 3 ? most[1] : most[2];
    const unit = /char/i.test(most[most.length - 1] as string) ? 'characters' : 'items';
    return `${label} can be at most ${n} ${unit}.`;
  }
  const least = /(?:String|Array) must contain at least (\d+) (character|element)\(s\)/i.exec(raw) ?? /Too small: expected (string|array) to have >=(\d+) (characters|items)/i.exec(raw);
  if (least) {
    const n = least.length === 3 ? least[1] : least[2];
    const unit = /char/i.test(least[least.length - 1] as string) ? 'characters' : 'items';
    return `${label} must be at least ${n} ${unit}.`;
  }
  if (/^required$/i.test(raw) || /^invalid input: expected \w+, received undefined$/i.test(raw)) return `${label} is required.`;
  if (/^invalid email/i.test(raw)) return `${label} is not a valid email address.`;
  if (/^invalid (uuid|guid)/i.test(raw)) return `${label} is not a valid choice.`;
  if (/^invalid (enum value|option)/i.test(raw)) return `${label} must be one of the allowed options.`;
  if (/^expected (string|number|boolean|array|object), received/i.test(raw) || /^invalid input: expected \w+, received/i.test(raw)) return `${label} has the wrong kind of value.`;
  return /[.!?]$/.test(raw) ? `${label}: ${raw}` : `${label}: ${raw}.`;
}

/**
 * The reason a 400 ERR-VALIDATION gives, field by field, in plain sentences, or undefined when it carries none. The backend's top-level message for these is
 * only "Validation failed"; the real reasons are in `details.fieldErrors` (and `details.formErrors`). Before this the shared reader returned just "Validation
 * failed", so a person whose input passed the browser but not the server (an over-long title, a missing required value) was told nothing about what to fix.
 */
export function describeValidationDetails(err: unknown): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  const parts: string[] = [];
  for (const [field, messages] of Object.entries(err.details?.fieldErrors ?? {})) {
    const first = Array.isArray(messages) ? messages[0] : undefined;
    if (typeof first === 'string' && first) parts.push(fieldSentence(field, first));
  }
  for (const m of err.details?.formErrors ?? []) if (typeof m === 'string' && m) parts.push(m);
  return parts.length ? parts.join(' ') : undefined;
}

/** Turn any caught value into a message worth showing a user. Never returns
 *  a bare "Request failed"-style non-answer when the backend sent a real
 *  reason — that fallback only fires for a value that genuinely isn't an
 *  Error at all (a thrown string/object, which nothing in this app throws
 *  deliberately). */
export function getErrorMessage(err: unknown, fallback = 'Something went wrong. Please try again.'): string {
  // The three licence refusals (read-only, module not licensed, user limit) get one plain wording everywhere.
  const licence = err instanceof ApiError ? licenseWording(err.code) : undefined;
  if (licence) return licence.message;
  const validation = describeValidationDetails(err);
  if (validation) return validation;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** The backend's error code (e.g. `ERR-DEPT-CODE-EXISTS`), when the failure
 *  came from the API — undefined for a network failure, a render exception,
 *  or anything else that isn't an ApiError. Useful for a handful of `case`
 *  branches (e.g. redirecting on ERR-SESSION-EXPIRED) without re-parsing
 *  the message string. */
export function getErrorCode(err: unknown): string | undefined {
  return err instanceof ApiError ? err.code : undefined;
}

/** True when the request never reached the server (offline, DNS, connection
 *  refused, CORS, timeout) — worth phrasing differently from "the server
 *  rejected this," since a retry is far more likely to help. */
export function isNetworkError(err: unknown): boolean {
  return err instanceof ApiError && err.isNetworkError;
}

/** A short reference string worth showing alongside a genuine server-fault
 *  (500-class) message, so a user reporting a bug has something to quote and
 *  an operator has something to grep the logs for. Absent for expected 4xx
 *  failures (validation, not-found, conflict) — only backend.ts's true
 *  catch-all attaches a requestId, deliberately, so this doesn't show up on
 *  routine "that code already exists" messages. */
export function getErrorReference(err: unknown): string | undefined {
  return err instanceof ApiError ? err.requestId : undefined;
}

/** Per-field validation messages from a 400 ERR-VALIDATION response (Zod's
 *  `error.flatten().fieldErrors`, attached by the backend's central error
 *  handler under `details`). Returns the first message for `field`, or
 *  undefined if this error didn't fail validation on that field — pass this
 *  straight to a form field's error slot instead of only showing one
 *  top-level banner/toast for the whole form regardless of which input was
 *  actually invalid. */
export function getFieldError(err: unknown, field: string): string | undefined {
  if (!(err instanceof ApiError)) return undefined;
  return err.details?.fieldErrors?.[field]?.[0];
}
