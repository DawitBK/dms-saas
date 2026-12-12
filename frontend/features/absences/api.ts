import { apiClient } from '../../shared/lib/apiClient';

export type AbsencePhase = 'UPCOMING' | 'ACTIVE' | 'ENDED' | 'CANCELLED';

export interface AbsenceView {
  id: string;
  userId: string;
  userName: string;
  standInUserId: string;
  standInName: string;
  /** First and last day, YYYY-MM-DD, in the organisation's business time zone. */
  startsOn: string;
  endsOn: string;
  reason: string | null;
  status: 'ACTIVE' | 'CANCELLED';
  phase: AbsencePhase;
  redirectedCount: number;
  skippedCount: number;
  createdAt: string;
}

export interface AbsenceRedirect {
  id: string;
  kind: 'APPROVAL' | 'LETTER';
  stepId: string;
  itemType: string | null;
  itemId: string | null;
  title: string | null;
  handedAt: string;
}

export interface StandInCandidate {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  departments: Array<{ id: string; name: string; code: string }>;
}

export interface CreateAbsenceInput {
  standInUserId: string;
  startsOn: string;
  endsOn: string;
  reason?: string;
  /** Approval administrators only: enter the period for somebody else. */
  userId?: string;
}

export const getMyAbsences = () => apiClient<{ data: { mine: AbsenceView[]; covering: AbsenceView[] } }>('/absences/mine');
export const getCurrentAbsences = () => apiClient<{ data: AbsenceView[] }>('/absences');
export const getStandInCandidates = () => apiClient<{ data: StandInCandidate[] }>('/absences/stand-in-candidates');
export const getAbsenceRedirects = (id: string) => apiClient<{ data: AbsenceRedirect[] }>(`/absences/${id}/redirects`);
export const createAbsence = (input: CreateAbsenceInput) =>
  apiClient<{ data: AbsenceView }>('/absences', { method: 'POST', body: JSON.stringify(input) });
export const cancelAbsence = (id: string) => apiClient<{ data: AbsenceView }>(`/absences/${id}/cancel`, { method: 'POST' });

/** Today's date in the browser's own zone as YYYY-MM-DD (the form's minimum; the server judges "today" in the organisation's zone). */
export function localIsoDate(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** "12 Dec 2026" from a YYYY-MM-DD date, without the browser's zone moving it by a day. */
export function formatIsoDay(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
