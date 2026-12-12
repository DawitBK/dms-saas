'use client';

import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { Users, X, Plus, Mail, UserCheck, Settings2 } from 'lucide-react';
import { createDistributionList, deleteDistributionList, listDistributionLists, searchCcCandidates, setLetterCc, updateDistributionList } from './api';
import type { CcCandidate, CcEntry, CcRecipient, DistributionList } from './types';
import { describeApiError } from '../../shared/lib/apiClient';
import { DMS_LIMITS } from '../../shared/lib/limits';
import { usePermissions } from '../../shared/hooks/usePermissions';
import { PERMISSIONS } from '../../shared/lib/permissions';

/** The most copy recipients one letter or list may carry; the server enforces the same number (MAX_CC_RECIPIENTS). */
export const MAX_CC = 30;

/** One copy recipient as the editor holds it. */
export interface CcItem {
  kind: 'USER' | 'EXTERNAL';
  userId: string | null;
  name: string;
  email: string | null;
  organization: string | null;
  /** Set once the copy was sent (the letter has been dispatched): such a row is shown as sent. */
  notifiedAt?: string | null;
}

/** What the server wants for each recipient: an account id, or the typed name, address and organisation. */
export function toEntries(items: CcItem[]): CcEntry[] {
  return items.map((c) =>
    c.kind === 'USER' && c.userId
      ? { userId: c.userId }
      : { name: c.name, email: c.email || undefined, organization: c.organization || undefined },
  );
}

export function fromRecipients(list: Array<Pick<CcRecipient, 'kind' | 'userId' | 'name' | 'email' | 'organization'> & { notifiedAt?: string | null }>): CcItem[] {
  return list.map((c) => ({ kind: c.kind, userId: c.userId, name: c.name, email: c.email, organization: c.organization, notifiedAt: c.notifiedAt ?? null }));
}

/** The same person is kept once: the same account, or the same e-mail address in any case. First one wins. */
export function mergeCc(current: CcItem[], incoming: CcItem[]): CcItem[] {
  const out = [...current];
  const users = new Set(out.map((c) => c.userId).filter(Boolean));
  const emails = new Set(out.map((c) => c.email?.toLowerCase()).filter(Boolean));
  for (const c of incoming) {
    if (out.length >= MAX_CC) break;
    if (c.userId && users.has(c.userId)) continue;
    const e = c.email?.toLowerCase();
    if (e && emails.has(e)) continue;
    if (c.userId) users.add(c.userId);
    if (e) emails.add(e);
    out.push(c);
  }
  return out;
}

const INPUT = 'ui-input w-full';

/**
 * The "Copy to (CC)" editor of a letter (and of a distribution list's members): people inside the organisation picked by name, people outside it
 * typed in, and whole distribution lists added at once. It only edits the list it is given; saving is the caller's.
 */
export function LetterCcEditor({
  value,
  onChange,
  disabled = false,
  allowLists = true,
}: {
  value: CcItem[];
  onChange: (next: CcItem[]) => void;
  disabled?: boolean;
  allowLists?: boolean;
}) {
  const { can } = usePermissions();
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [ext, setExt] = useState({ name: '', email: '', organization: '' });
  const [listId, setListId] = useState('');
  const [managing, setManaging] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const candidates = useQuery({
    queryKey: ['cc-candidates', debounced],
    queryFn: () => searchCcCandidates(debounced),
    enabled: debounced.length >= 2 && !disabled,
    staleTime: 15_000,
  });
  const lists = useQuery({ queryKey: ['distribution-lists'], queryFn: listDistributionLists, enabled: allowLists && !disabled, staleTime: 15_000 });

  const full = value.length >= MAX_CC;
  const taken = new Set(value.map((c) => c.userId).filter(Boolean));
  const shown: CcCandidate[] = debounced.length >= 2 ? (candidates.data?.data ?? []).filter((c) => !taken.has(c.id)) : [];

  const addInternal = (c: CcCandidate) => {
    onChange(mergeCc(value, [{ kind: 'USER', userId: c.id, name: c.name, email: c.email, organization: null }]));
    setQuery('');
  };

  const addExternal = () => {
    const name = ext.name.trim();
    if (!name) return;
    const email = ext.email.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      toast.error('That e-mail address does not look right');
      return;
    }
    onChange(mergeCc(value, [{ kind: 'EXTERNAL', userId: null, name, email: email || null, organization: ext.organization.trim() || null }]));
    setExt({ name: '', email: '', organization: '' });
  };

  const addList = () => {
    const list = lists.data?.data.find((l) => l.id === listId);
    if (!list) return;
    const before = value.length;
    const next = mergeCc(value, fromRecipients(list.members));
    onChange(next);
    setListId('');
    const added = next.length - before;
    toast.success(added > 0 ? `${added} recipient${added > 1 ? 's' : ''} added from ${list.name}` : `Everyone in ${list.name} is already on the list`);
  };

  return (
    <div className="space-y-3" data-testid="cc-editor">
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          Copy to (CC) <span className="font-normal" style={{ color: 'var(--text-muted)' }}>({value.length} of {MAX_CC})</span>
        </span>
        {allowLists && can(PERMISSIONS.LETTER_REGISTER) && !disabled && (
          <button type="button" onClick={() => setManaging(true)} className="inline-flex items-center gap-1 text-[12px]" style={{ color: 'var(--brand-600)' }}>
            <Settings2 className="h-3.5 w-3.5" /> Manage distribution lists
          </button>
        )}
      </div>

      {value.length === 0 ? (
        <p className="text-[12px]" style={{ color: 'var(--text-muted)' }}>No one is copied.</p>
      ) : (
        <ul className="flex flex-wrap gap-2" aria-label="Copy recipients">
          {value.map((c, i) => (
            <li
              key={`${c.userId ?? c.email ?? c.name}-${i}`}
              className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px]"
              style={{ borderColor: 'var(--border)' }}
              data-testid="cc-item"
            >
              {c.kind === 'USER' ? <UserCheck className="h-3.5 w-3.5" aria-hidden="true" /> : <Mail className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>
                {c.name}
                {c.kind === 'EXTERNAL' && c.organization ? ` (${c.organization})` : ''}
                {c.kind === 'EXTERNAL' && c.email ? ` <${c.email}>` : ''}
              </span>
              {c.notifiedAt && <span className="rounded bg-emerald-100 px-1.5 text-[10px] font-semibold text-emerald-800">copy sent</span>}
              {!disabled && !c.notifiedAt && (
                <button type="button" aria-label={`Remove ${c.name} from the copy list`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {!disabled && (
        <>
          <div className="relative">
            <input
              type="search"
              aria-label="Add a person in the organisation to the copy list"
              placeholder={full ? 'The copy list is full' : 'Add someone from the organisation: type a name or e-mail…'}
              value={query}
              disabled={full}
              maxLength={100}
              onChange={(e) => setQuery(e.target.value)}
              className={INPUT}
            />
            {shown.length > 0 && (
              <ul className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-md border bg-white shadow-lg dark:bg-gray-900" style={{ borderColor: 'var(--border)' }} role="listbox">
                {shown.map((c) => (
                  <li key={c.id}>
                    <button type="button" role="option" aria-selected="false" onClick={() => addInternal(c)} className="block w-full px-3 py-2 text-left text-[13px] hover:bg-gray-50 dark:hover:bg-gray-800">
                      {c.name} <span style={{ color: 'var(--text-muted)' }}>{c.email}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
            <input aria-label="External recipient name" placeholder="Outside the organisation: name" value={ext.name} maxLength={DMS_LIMITS.ccName} disabled={full} onChange={(e) => setExt({ ...ext, name: e.target.value })} className={INPUT} />
            <input aria-label="External recipient e-mail" placeholder="E-mail (a copy is sent to it)" type="email" value={ext.email} maxLength={DMS_LIMITS.ccEmail} disabled={full} onChange={(e) => setExt({ ...ext, email: e.target.value })} className={INPUT} />
            <input aria-label="External recipient organisation" placeholder="Organisation" value={ext.organization} maxLength={DMS_LIMITS.ccOrganization} disabled={full} onChange={(e) => setExt({ ...ext, organization: e.target.value })} className={INPUT} />
            <button type="button" onClick={addExternal} disabled={full || !ext.name.trim()} className="ui-btn ui-btn-secondary inline-flex items-center gap-1">
              <Plus className="h-4 w-4" /> Add
            </button>
          </div>

          {allowLists && (lists.data?.data.length ?? 0) > 0 && (
            <div className="flex gap-2">
              <select aria-label="Distribution list" value={listId} onChange={(e) => setListId(e.target.value)} className={INPUT}>
                <option value="">Add a distribution list…</option>
                {lists.data?.data.map((l) => (
                  <option key={l.id} value={l.id}>{l.name} ({l.members.length})</option>
                ))}
              </select>
              <button type="button" onClick={addList} disabled={!listId || full} className="ui-btn ui-btn-secondary inline-flex items-center gap-1 whitespace-nowrap">
                <Users className="h-4 w-4" /> Add members
              </button>
            </div>
          )}
          <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            The copy list is printed on the letter and fixed when it is submitted. When the letter is dispatched, people in the organisation are notified and can open it;
            people outside it who have an e-mail address are sent the letter.
          </p>
        </>
      )}

      {managing && <DistributionListsModal onClose={() => setManaging(false)} />}
    </div>
  );
}

type ListForm = { id: string | null; name: string; description: string; members: CcItem[] };
const emptyForm: ListForm = { id: null, name: '', description: '', members: [] };

/** The registry's distribution lists: named groups of copy recipients that a letter can take in one click. */
export function DistributionListsModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const lists = useQuery({ queryKey: ['distribution-lists'], queryFn: listDistributionLists });
  const [form, setForm] = useState<ListForm | null>(null);
  const [saving, setSaving] = useState(false);

  const edit = (l: DistributionList) => setForm({ id: l.id, name: l.name, description: l.description ?? '', members: fromRecipients(l.members) });

  const save = async () => {
    if (!form) return;
    setSaving(true);
    try {
      const input = { name: form.name.trim(), description: form.description.trim() || undefined, members: toEntries(form.members) };
      if (form.id) await updateDistributionList(form.id, input);
      else await createDistributionList(input);
      toast.success(form.id ? 'Distribution list saved' : 'Distribution list created');
      setForm(null);
      await qc.invalidateQueries({ queryKey: ['distribution-lists'] });
    } catch (e) {
      toast.error(describeApiError(e, 'Could not save the distribution list'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (l: DistributionList) => {
    if (!window.confirm(`Delete the distribution list "${l.name}"? Letters that already took its members keep them.`)) return;
    try {
      await deleteDistributionList(l.id);
      toast.success('Distribution list deleted');
      await qc.invalidateQueries({ queryKey: ['distribution-lists'] });
    } catch (e) {
      toast.error(describeApiError(e, 'Could not delete the distribution list'));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-6 dark:bg-gray-900" role="dialog" aria-label="Distribution lists">
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-lg font-semibold">Distribution lists</h3>
            <p className="mt-1 text-[13px]" style={{ color: 'var(--text-muted)' }}>
              A list is a named group of copy recipients. Choosing it on a letter copies its members onto that letter; changing the list later does not change letters already written.
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close distribution lists"><X className="h-5 w-5" /></button>
        </div>

        {form ? (
          <div className="mt-4 space-y-3">
            <label className="block text-[12px] font-medium" htmlFor="dl-name">Name *</label>
            <input id="dl-name" className={INPUT} maxLength={DMS_LIMITS.distributionListName} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <label className="block text-[12px] font-medium" htmlFor="dl-desc">Description</label>
            <input id="dl-desc" className={INPUT} maxLength={DMS_LIMITS.distributionListDescription} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <LetterCcEditor value={form.members} onChange={(members) => setForm({ ...form, members })} allowLists={false} />
            <div className="flex gap-3">
              <button type="button" className="ui-btn ui-btn-secondary" onClick={() => setForm(null)} disabled={saving}>Cancel</button>
              <button type="button" className="ui-btn ui-btn-primary" onClick={() => void save()} disabled={saving || !form.name.trim() || form.members.length === 0}>
                {saving ? 'Saving…' : 'Save list'}
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-4">
            <button type="button" className="ui-btn ui-btn-primary inline-flex items-center gap-1" onClick={() => setForm(emptyForm)}>
              <Plus className="h-4 w-4" /> New list
            </button>
            {lists.isLoading ? (
              <p className="mt-4 text-[13px]">Loading…</p>
            ) : (lists.data?.data.length ?? 0) === 0 ? (
              <p className="mt-4 text-[13px]" style={{ color: 'var(--text-muted)' }}>No distribution lists yet.</p>
            ) : (
              <ul className="mt-4 divide-y" style={{ borderColor: 'var(--border)' }} data-testid="distribution-lists">
                {lists.data?.data.map((l) => (
                  <li key={l.id} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <div className="font-medium">{l.name} <span className="text-[12px] font-normal" style={{ color: 'var(--text-muted)' }}>({l.members.length})</span></div>
                      <div className="truncate text-[12px]" style={{ color: 'var(--text-muted)' }}>{l.members.map((m) => m.name).join('; ')}</div>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <button type="button" className="ui-btn ui-btn-secondary" onClick={() => edit(l)}>Edit</button>
                      <button type="button" className="ui-btn ui-btn-secondary" onClick={() => void remove(l)} aria-label={`Delete ${l.name}`}>Delete</button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The copy-to card on a letter's page. The drafter edits it while the letter is a draft or returned (then it is frozen with the letter); everyone
 * else who can read the letter sees who is copied and whether each copy has been sent. Give it a `key` that changes when the stored list changes,
 * so the editor starts again from what the server holds.
 */
export function LetterCcCard({
  letterId,
  recipients,
  editable,
  onSaved,
}: {
  letterId: string;
  recipients: CcRecipient[];
  editable: boolean;
  onSaved: () => void;
}) {
  const [items, setItems] = useState<CcItem[]>(() => fromRecipients(recipients));
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(toEntries(items)) !== JSON.stringify(toEntries(fromRecipients(recipients)));

  const save = async () => {
    setSaving(true);
    try {
      await setLetterCc(letterId, toEntries(items));
      toast.success('Copy list saved');
      onSaved();
    } catch (e) {
      toast.error(describeApiError(e, 'Could not save the copy list'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="ui-card mt-4" data-testid="letter-cc-card">
      <LetterCcEditor value={items} onChange={setItems} disabled={!editable} />
      {editable && (
        <div className="mt-3 flex justify-end">
          <button type="button" className="ui-btn ui-btn-primary" onClick={() => void save()} disabled={!dirty || saving}>
            {saving ? 'Saving…' : 'Save copy list'}
          </button>
        </div>
      )}
    </div>
  );
}
