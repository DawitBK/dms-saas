'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Plane, Users, X, ChevronDown, ChevronRight, FileText, Mail } from 'lucide-react';
import {
  cancelAbsence,
  createAbsence,
  formatIsoDay,
  getAbsenceRedirects,
  getCurrentAbsences,
  getMyAbsences,
  getStandInCandidates,
  localIsoDate,
  type AbsencePhase,
  type AbsenceView,
} from './api';
import { describeApiError } from '../../shared/lib/apiClient';
import { DMS_LIMITS } from '../../shared/lib/limits';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { PERMISSIONS } from '../../shared/lib/permissions';

/**
 * Out-of-office. A person names a stand-in and a period; while it runs, the approval and letter steps that wait on that person by name are
 * handed to the stand-in (same rules as delegating by hand: the stand-in must be able to decide the item, must not be its author, and must be
 * in its department; a step the stand-in may not take stays with the person and is counted here).
 */

const INPUT = 'ui-input w-full';
const LABEL = 'block text-xs font-semibold text-text-secondary mb-1';

const PHASE_LABEL: Record<AbsencePhase, string> = { UPCOMING: 'Upcoming', ACTIVE: 'Away now', ENDED: 'Ended', CANCELLED: 'Cancelled' };
const PHASE_STYLE: Record<AbsencePhase, string> = {
  UPCOMING: 'bg-sky-500/10 text-sky-700',
  ACTIVE: 'bg-amber-500/15 text-amber-700',
  ENDED: 'bg-gray-500/10 text-gray-600',
  CANCELLED: 'bg-gray-500/10 text-gray-500',
};

function PhaseBadge({ phase }: { phase: AbsencePhase }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${PHASE_STYLE[phase]}`}>{PHASE_LABEL[phase]}</span>;
}

function period(a: Pick<AbsenceView, 'startsOn' | 'endsOn'>): string {
  return a.startsOn === a.endsOn ? formatIsoDay(a.startsOn) : `${formatIsoDay(a.startsOn)} to ${formatIsoDay(a.endsOn)}`;
}

function Redirects({ absenceId }: { absenceId: string }) {
  const { data, isLoading } = useQuery({ queryKey: ['absence-redirects', absenceId], queryFn: () => getAbsenceRedirects(absenceId) });
  if (isLoading) return <div className="ui-skeleton h-8 rounded-lg mt-2" />;
  const rows = data?.data ?? [];
  if (rows.length === 0) return <p className="mt-2 text-xs text-text-muted">Nothing has been handed over yet.</p>;
  return (
    <ul className="mt-2 space-y-1" data-testid="absence-redirects">
      {rows.map((r) => (
        <li key={r.id} className="flex items-center gap-2 text-xs text-text-secondary">
          {r.kind === 'LETTER' ? <Mail className="h-3.5 w-3.5 shrink-0" /> : <FileText className="h-3.5 w-3.5 shrink-0" />}
          <span className="truncate">{r.title ?? (r.kind === 'LETTER' ? 'A letter' : 'An approval')}</span>
          <span className="ml-auto shrink-0 text-text-muted">{new Date(r.handedAt).toLocaleString()}</span>
        </li>
      ))}
    </ul>
  );
}

function AbsenceRow({ a, perspective, onCancel, cancelling }: { a: AbsenceView; perspective: 'mine' | 'covering' | 'admin'; onCancel?: () => void; cancelling?: boolean }) {
  const [open, setOpen] = useState(false);
  const who = perspective === 'mine' ? `Covered by ${a.standInName}` : perspective === 'covering' ? `You cover for ${a.userName}` : `${a.userName}, covered by ${a.standInName}`;
  const cancellable = onCancel && a.status === 'ACTIVE' && a.phase !== 'ENDED';
  return (
    <div className="rounded-xl border border-border p-3.5" data-testid="absence-row">
      <div className="flex items-start gap-3">
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-0.5 text-text-muted" aria-label={open ? 'Hide what was handed over' : 'Show what was handed over'} aria-expanded={open}>
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-text-primary">{period(a)}</span>
            <PhaseBadge phase={a.phase} />
          </div>
          <p className="text-xs text-text-secondary mt-0.5">{who}</p>
          {a.reason && <p className="text-xs text-text-muted mt-0.5">{a.reason}</p>}
          <p className="text-xs text-text-muted mt-1">
            {a.redirectedCount === 0 ? 'Nothing handed over yet' : `${a.redirectedCount} ${a.redirectedCount === 1 ? 'item' : 'items'} handed over`}
            {a.skippedCount > 0 && (
              <span className="text-amber-700" data-testid="absence-skipped">
                {' '}· {a.skippedCount} could not be handed over{perspective === 'covering' ? '' : ' and still wait on the person'}
              </span>
            )}
          </p>
        </div>
        {cancellable && (
          <button type="button" onClick={onCancel} disabled={cancelling} className="ui-btn ui-btn-secondary !py-1 !px-2.5 text-[12px] shrink-0">
            <X className="h-3.5 w-3.5" /> {a.phase === 'ACTIVE' ? 'End now' : 'Cancel'}
          </button>
        )}
      </div>
      {open && <Redirects absenceId={a.id} />}
    </div>
  );
}

export function OutOfOfficePanel() {
  const qc = useQueryClient();
  const { can } = usePermissions();
  const isApprovalAdmin = can(PERMISSIONS.APPROVAL_ADMIN);
  const [standInUserId, setStandInUserId] = useState('');
  const [startsOn, setStartsOn] = useState('');
  const [endsOn, setEndsOn] = useState('');
  const [reason, setReason] = useState('');

  const mine = useQuery({ queryKey: ['absences', 'mine'], queryFn: getMyAbsences });
  const candidates = useQuery({ queryKey: ['absences', 'stand-in-candidates'], queryFn: getStandInCandidates, staleTime: 60_000 });
  const everyone = useQuery({ queryKey: ['absences', 'current'], queryFn: getCurrentAbsences, enabled: isApprovalAdmin });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['absences'] });
    void qc.invalidateQueries({ queryKey: ['absence-redirects'] });
  };

  const create = useMutation({
    mutationFn: () => createAbsence({ standInUserId, startsOn, endsOn, reason: reason.trim() || undefined }),
    onSuccess: () => {
      toast.success('Out-of-office saved');
      setStandInUserId('');
      setStartsOn('');
      setEndsOn('');
      setReason('');
      refresh();
    },
    onError: (e: unknown) => toast.error(describeApiError(e, 'Could not save the out-of-office period')),
  });

  const cancel = useMutation({
    mutationFn: (id: string) => cancelAbsence(id),
    onSuccess: () => {
      toast.success('Out-of-office ended');
      refresh();
    },
    onError: (e: unknown) => toast.error(describeApiError(e, 'Could not end the period')),
  });

  const today = localIsoDate();
  const datesOk = Boolean(startsOn && endsOn && endsOn >= startsOn && endsOn >= today);
  const canSave = Boolean(standInUserId && datesOk) && !create.isPending;
  const myRows = mine.data?.data.mine ?? [];
  const covering = mine.data?.data.covering ?? [];
  const live = myRows.filter((a) => a.status === 'ACTIVE' && a.phase !== 'ENDED');
  const past = myRows.filter((a) => !(a.status === 'ACTIVE' && a.phase !== 'ENDED'));

  return (
    <div className="space-y-7" data-testid="out-of-office-panel">
      <div>
        <h2 className="text-base font-bold text-text-primary flex items-center gap-2">
          <Plane className="h-4 w-4" /> Out of office
        </h2>
        <p className="text-xs text-text-muted mt-1 max-w-2xl">
          Going away? Name a colleague to cover. While you are away, approvals and letters that wait on you by name are handed to them, so
          nothing sits unanswered. They are held to the same rules as when you delegate by hand: they must be able to decide the item, must not
          be its author, and must belong to its department; anything they may not take stays with you and is counted below.
        </p>
      </div>

      {covering.length > 0 && (
        <section className="space-y-2" data-testid="covering-section">
          <h3 className="text-sm font-semibold text-text-primary flex items-center gap-2"><Users className="h-4 w-4" /> You are covering for</h3>
          {covering.map((a) => (
            <AbsenceRow key={a.id} a={a} perspective="covering" />
          ))}
        </section>
      )}

      <section className="space-y-3" data-testid="absence-form">
        <h3 className="text-sm font-semibold text-text-primary">Set an out-of-office period</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className={LABEL} htmlFor="ooo-start">First day away</label>
            <input id="ooo-start" type="date" className={INPUT} min={today} value={startsOn} onChange={(e) => setStartsOn(e.target.value)} />
          </div>
          <div>
            <label className={LABEL} htmlFor="ooo-end">Last day away</label>
            <input id="ooo-end" type="date" className={INPUT} min={startsOn || today} value={endsOn} onChange={(e) => setEndsOn(e.target.value)} />
          </div>
          <div className="sm:col-span-2">
            <label className={LABEL} htmlFor="ooo-standin">Who covers for you</label>
            <select id="ooo-standin" className={INPUT} value={standInUserId} onChange={(e) => setStandInUserId(e.target.value)} disabled={candidates.isLoading}>
              <option value="">{candidates.isLoading ? 'Loading people…' : 'Choose a colleague'}</option>
              {(candidates.data?.data ?? []).map((u) => (
                <option key={u.id} value={u.id}>
                  {`${u.firstName} ${u.lastName}`.trim()}
                  {u.departments[0] ? ` (${u.departments[0].name})` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="sm:col-span-2">
            <label className={LABEL} htmlFor="ooo-reason">Reason (optional)</label>
            <input id="ooo-reason" className={INPUT} maxLength={DMS_LIMITS.absenceReason} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Annual leave, field visit…" />
          </div>
        </div>
        {startsOn && endsOn && endsOn < startsOn && <p className="text-xs text-red-600">The last day cannot be before the first day.</p>}
        <div>
          <button type="button" className="ui-btn ui-btn-primary" disabled={!canSave} onClick={() => create.mutate()}>
            {create.isPending ? 'Saving…' : 'Save out-of-office'}
          </button>
        </div>
      </section>

      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-text-primary">Your periods</h3>
        {mine.isLoading ? (
          <div className="ui-skeleton h-16 rounded-xl" />
        ) : myRows.length === 0 ? (
          <p className="text-xs text-text-muted">You have not set one. Nothing is redirected while you are away.</p>
        ) : (
          <>
            {live.map((a) => (
              <AbsenceRow key={a.id} a={a} perspective="mine" onCancel={() => cancel.mutate(a.id)} cancelling={cancel.isPending} />
            ))}
            {past.map((a) => (
              <AbsenceRow key={a.id} a={a} perspective="mine" />
            ))}
          </>
        )}
      </section>

      {isApprovalAdmin && (
        <section className="space-y-2" data-testid="away-now-section">
          <h3 className="text-sm font-semibold text-text-primary">Away now and coming up, organisation-wide</h3>
          {everyone.isLoading ? (
            <div className="ui-skeleton h-16 rounded-xl" />
          ) : (everyone.data?.data ?? []).length === 0 ? (
            <p className="text-xs text-text-muted">Nobody is away or has a period set.</p>
          ) : (
            (everyone.data?.data ?? []).map((a) => (
              <AbsenceRow key={a.id} a={a} perspective="admin" onCancel={() => cancel.mutate(a.id)} cancelling={cancel.isPending} />
            ))
          )}
        </section>
      )}
    </div>
  );
}
