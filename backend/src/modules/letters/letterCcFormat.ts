// CC ("copy to") lists on letters: the parts that need no database, shared by the service, the PDF renderer and the tests.
//
// A copy recipient is either a person inside the organisation (kind USER, a DMS account) or a person outside it (kind EXTERNAL: a name, an
// optional e-mail address and organisation). The same shape is used for a distribution list's members.

import { z } from 'zod';

/** The column widths of letter_cc_recipients / letter_distribution_list_members, which the frontend's DMS_LIMITS must equal. */
export const CC_LIMITS = {
  ccName: 255,
  ccEmail: 255,
  ccOrganization: 255,
  listName: 120,
  listDescription: 500,
} as const;

/** The most copy recipients one letter or one distribution list may carry (a printed CC line past this is unreadable). */
export const MAX_CC_RECIPIENTS = 30;

const internalEntry = z.object({ userId: z.string().guid() }).strict();
const externalEntry = z
  .object({
    name: z.string().trim().min(1).max(CC_LIMITS.ccName),
    email: z
      .string()
      .trim()
      .toLowerCase()
      .email()
      .max(CC_LIMITS.ccEmail)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    organization: z.string().trim().max(CC_LIMITS.ccOrganization).optional().or(z.literal('').transform(() => undefined)),
  })
  .strict();

/** One entry as a client sends it: an internal person by account id, or an external one by name. */
export const ccEntrySchema = z.union([internalEntry, externalEntry]);
export type CcEntryInput = z.infer<typeof ccEntrySchema>;

export const setLetterCcSchema = z.object({
  recipients: z.array(ccEntrySchema).max(MAX_CC_RECIPIENTS).default([]),
  /** Distribution lists whose members are copied onto the letter now (a snapshot; later edits to the list do not touch the letter). */
  listIds: z.array(z.string().guid()).max(10).default([]),
});

export const distributionListSchema = z.object({
  name: z.string().trim().min(1).max(CC_LIMITS.listName),
  description: z.string().trim().max(CC_LIMITS.listDescription).optional().or(z.literal('').transform(() => undefined)),
  members: z.array(ccEntrySchema).max(MAX_CC_RECIPIENTS),
});

/** A recipient after the server has resolved it: an internal one carries the account's own name. */
export type ResolvedCc = {
  kind: 'USER' | 'EXTERNAL';
  userId: string | null;
  name: string;
  email: string | null;
  organization: string | null;
};

/** Drop duplicates, first one wins: the same account twice, or the same e-mail address twice (case does not matter). */
export function dedupeCc<T extends { kind: string; userId: string | null; email: string | null }>(list: T[]): T[] {
  const seenUsers = new Set<string>();
  const seenEmails = new Set<string>();
  const out: T[] = [];
  for (const item of list) {
    if (item.userId) {
      if (seenUsers.has(item.userId)) continue;
      seenUsers.add(item.userId);
    }
    const email = item.email?.toLowerCase();
    if (email) {
      if (seenEmails.has(email)) continue;
      seenEmails.add(email);
    }
    out.push(item);
  }
  return out;
}

/**
 * The text of the "CC:" line printed on the letter: names in order, an external one followed by the organisation in brackets when it has one,
 * separated by semicolons. Empty list gives null (no line is printed).
 */
export function formatCcLine(list: Array<Pick<ResolvedCc, 'name' | 'organization' | 'kind'>>): string | null {
  if (list.length === 0) return null;
  return list
    .map((c) => (c.kind === 'EXTERNAL' && c.organization ? `${c.name} (${c.organization})` : c.name))
    .join('; ');
}
