"use client";

import React, { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Briefcase, Plus, Loader2, X, Lock, Unlock, Trash2 } from 'lucide-react';
import { apiClient, describeApiError } from '@/shared/lib/apiClient';
import { DocumentMultiPicker, type PickedDocument } from '@/shared/components/DocumentMultiPicker';
import { PaginationControls } from '@/shared/components/ui/PaginationControls';
import { DMS_LIMITS } from '../../shared/lib/limits';

/**
 * Cases (matters). A case groups the documents of one piece of work (a dispute, a procurement, an investigation). A retention policy whose
 * trigger event is CASE_CLOSED starts its clock on the day the case is closed, so every document of the case is kept for the same period
 * counted from the same day. Documents are added and removed only while the case is open; closing starts the clocks, reopening clears them.
 */

type CaseStatus = 'OPEN' | 'CLOSED';

interface CaseItem {
  id: string;
  reference: string;
  title: string;
  description: string | null;
  departmentId: string | null;
  departmentName: string | null;
  status: CaseStatus;
  openedByName: string | null;
  openedAt: string;
  closedByName: string | null;
  closedAt: string | null;
  closureNote: string | null;
  documentCount: number;
}

interface CaseDocument {
  id: string;
  title: string;
  documentName: string;
  status: string;
  retentionClass: string;
  disposalEligibleDate: string | null;
}

interface Department {
  id: string;
  name: string;
}

const PAGE_SIZE = 15;
const INPUT = 'w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white';
const LABEL = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1';
const SECONDARY_BTN =
  'px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50';
const PRIMARY_BTN = 'px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50';

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

function StatusBadge({ status }: { status: CaseStatus }) {
  return status === 'OPEN' ? (
    <span className="inline-flex items-center rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-medium text-green-800 dark:bg-green-900/40 dark:text-green-300">Open</span>
  ) : (
    <span className="inline-flex items-center rounded-full bg-gray-200 px-2.5 py-0.5 text-xs font-medium text-gray-800 dark:bg-gray-700 dark:text-gray-200">Closed</span>
  );
}

export function CasesConsole() {
  const [cases, setCases] = useState<CaseItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<'' | CaseStatus>('');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [departments, setDepartments] = useState<Department[]>([]);

  const [showCreate, setShowCreate] = useState(false);
  const [saving, setSaving] = useState(false);
  const [createForm, setCreateForm] = useState({ reference: '', title: '', description: '', departmentId: '' });
  const [createDocs, setCreateDocs] = useState<PickedDocument[]>([]);

  const [detail, setDetail] = useState<(CaseItem & { documents: CaseDocument[] }) | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [addDocs, setAddDocs] = useState<PickedDocument[]>([]);
  const [closing, setClosing] = useState(false);
  const [closureNote, setClosureNote] = useState('');

  // A search is sent a moment after typing stops, not on every key.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const fetchCases = useCallback(
    () =>
      apiClient<{ data: CaseItem[]; meta: { total: number; totalPages: number } }>(
        `/cases?page=${page}&limit=${PAGE_SIZE}${status ? `&status=${status}` : ''}${search ? `&q=${encodeURIComponent(search)}` : ''}`,
      )
        .then((res) => {
          setCases(res.data ?? []);
          setTotal(res.meta?.total ?? 0);
          setTotalPages(res.meta?.totalPages ?? 1);
        })
        .catch((error: unknown) => toast.error(describeApiError(error, 'Failed to load cases')))
        .finally(() => setLoading(false)),
    [page, status, search],
  );

  useEffect(() => {
    void fetchCases();
  }, [fetchCases]);

  useEffect(() => {
    apiClient<{ data: Department[] }>('/departments')
      .then((res) => setDepartments(res.data ?? []))
      .catch(() => setDepartments([]));
  }, []);

  const reload = async () => {
    setLoading(true);
    await fetchCases();
  };

  const openDetail = async (item: CaseItem) => {
    setDetail({ ...item, documents: [] });
    setAddDocs([]);
    setClosing(false);
    setClosureNote('');
    setDetailLoading(true);
    try {
      const res = await apiClient<{ data: CaseItem & { documents: CaseDocument[] } }>(`/cases/${item.id}`);
      setDetail(res.data);
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to load the case'));
    } finally {
      setDetailLoading(false);
    }
  };

  /** After any change: show the fresh case and refresh the list behind it. */
  const refreshDetail = async (id: string) => {
    const res = await apiClient<{ data: CaseItem & { documents: CaseDocument[] } }>(`/cases/${id}`);
    setDetail(res.data);
    void fetchCases();
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      await apiClient('/cases', {
        method: 'POST',
        body: JSON.stringify({
          reference: createForm.reference.trim() || undefined,
          title: createForm.title.trim(),
          description: createForm.description.trim() || undefined,
          departmentId: createForm.departmentId || undefined,
          documentIds: createDocs.map((d) => d.id),
        }),
      });
      toast.success('Case opened');
      setShowCreate(false);
      setCreateForm({ reference: '', title: '', description: '', departmentId: '' });
      setCreateDocs([]);
      setPage(1);
      await reload();
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to open the case'));
    } finally {
      setSaving(false);
    }
  };

  const handleAddDocuments = async () => {
    if (!detail || addDocs.length === 0) return;
    setSaving(true);
    try {
      await apiClient(`/cases/${detail.id}/documents`, { method: 'POST', body: JSON.stringify({ documentIds: addDocs.map((d) => d.id) }) });
      toast.success(`${addDocs.length} document${addDocs.length > 1 ? 's' : ''} added to the case`);
      setAddDocs([]);
      await refreshDetail(detail.id);
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to add documents'));
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async (doc: CaseDocument) => {
    if (!detail) return;
    setSaving(true);
    try {
      await apiClient(`/cases/${detail.id}/documents/${doc.id}`, { method: 'DELETE' });
      toast.success('Document removed from the case');
      await refreshDetail(detail.id);
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to remove the document'));
    } finally {
      setSaving(false);
    }
  };

  const handleClose = async () => {
    if (!detail) return;
    setSaving(true);
    try {
      const res = await apiClient<{ data: { retentionClocksStarted: number } }>(`/cases/${detail.id}/close`, {
        method: 'POST',
        body: JSON.stringify({ closureNote: closureNote.trim() || undefined }),
      });
      const n = res.data.retentionClocksStarted;
      toast.success(n > 0 ? `Case closed. The retention clock started for ${n} document${n > 1 ? 's' : ''}.` : 'Case closed.');
      setClosing(false);
      setClosureNote('');
      await refreshDetail(detail.id);
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to close the case'));
    } finally {
      setSaving(false);
    }
  };

  const handleReopen = async () => {
    if (!detail) return;
    setSaving(true);
    try {
      await apiClient(`/cases/${detail.id}/reopen`, { method: 'POST', body: JSON.stringify({}) });
      toast.success('Case reopened. The retention clocks it started were cleared.');
      await refreshDetail(detail.id);
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to reopen the case'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white dark:bg-gray-900 rounded-lg border border-gray-200 dark:border-gray-700">
      <div className="p-6 border-b border-gray-200 dark:border-gray-700">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-gray-900 dark:text-white flex items-center space-x-2">
              <Briefcase className="h-5 w-5" />
              <span>Cases</span>
            </h2>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
              A case gathers the documents of one matter. A retention policy whose trigger event is <code>CASE_CLOSED</code> starts counting when you close the case.
            </p>
          </div>
          <button onClick={() => setShowCreate(true)} className="flex shrink-0 items-center space-x-2 whitespace-nowrap px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">
            <Plus className="h-4 w-4" />
            <span>New case</span>
          </button>
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <input
            type="search"
            aria-label="Search cases"
            placeholder="Reference or title…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            maxLength={100}
            className={`${INPUT} sm:w-72`}
          />
          <select
            aria-label="Filter by status"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as '' | CaseStatus);
              setPage(1);
            }}
            className={`${INPUT} sm:w-40`}
          >
            <option value="">All cases</option>
            <option value="OPEN">Open</option>
            <option value="CLOSED">Closed</option>
          </select>
          <span className="text-sm text-gray-500 dark:text-gray-400" role="status">
            {loading ? 'Loading…' : `${total} ${total === 1 ? 'case' : 'cases'}`}
          </span>
        </div>
      </div>

      <div className="p-6">
        {loading && cases.length === 0 ? (
          <div className="flex items-center justify-center h-40">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          </div>
        ) : cases.length === 0 ? (
          <div className="text-center py-12">
            <Briefcase className="h-12 w-12 text-gray-400 mx-auto mb-3" />
            <p className="text-gray-600 dark:text-gray-400 font-medium">{search || status ? 'No case matches.' : 'No cases yet'}</p>
            {!search && !status && (
              <p className="text-gray-500 text-sm mt-1">Open a case, add its documents, and close it when the matter ends.</p>
            )}
          </div>
        ) : (
          <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
            <table className="w-full" data-testid="cases-table">
              <thead className="bg-gray-50 dark:bg-gray-800">
                <tr>
                  {['Reference', 'Title', 'Department', 'Status', 'Documents', 'Opened', 'Closed'].map((h) => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                {cases.map((c) => (
                  <tr key={c.id} className="hover:bg-gray-50 dark:hover:bg-gray-800" data-testid="case-row">
                    <td className="px-4 py-3">
                      <button onClick={() => void openDetail(c)} className="text-sm font-medium text-blue-600 hover:underline dark:text-blue-400">
                        {c.reference}
                      </button>
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-900 dark:text-gray-100">{c.title}</td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{c.departmentName ?? '—'}</td>
                    <td className="px-4 py-3">
                      <StatusBadge status={c.status} />
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{c.documentCount}</td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{day(c.openedAt)}</td>
                    <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{day(c.closedAt) || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {totalPages > 1 && (
              <PaginationControls page={page} onPageChange={setPage} hasPrevious={page > 1} hasNext={page < totalPages} totalPages={totalPages} />
            )}
          </div>
        )}
      </div>

      {showCreate && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto" role="dialog" aria-label="New case">
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">New case</h3>
            <form onSubmit={handleCreate} className="space-y-4">
              <div>
                <label className={LABEL} htmlFor="case-title">
                  Title *
                </label>
                <input
                  id="case-title"
                  type="text"
                  required
                  maxLength={DMS_LIMITS.caseTitle}
                  value={createForm.title}
                  onChange={(e) => setCreateForm({ ...createForm, title: e.target.value })}
                  className={INPUT}
                />
              </div>
              <div>
                <label className={LABEL} htmlFor="case-reference">
                  Reference
                </label>
                <input
                  id="case-reference"
                  type="text"
                  maxLength={DMS_LIMITS.caseReference}
                  value={createForm.reference}
                  onChange={(e) => setCreateForm({ ...createForm, reference: e.target.value })}
                  pattern="[A-Za-z0-9][A-Za-z0-9._/ \-]*"
                  title="Letters, digits, space and . _ / - only"
                  placeholder="Leave empty to number it automatically (CASE-year-0001)"
                  className={INPUT}
                />
              </div>
              <div>
                <label className={LABEL} htmlFor="case-description">
                  Description
                </label>
                <textarea
                  id="case-description"
                  rows={3}
                  maxLength={DMS_LIMITS.caseDescription}
                  value={createForm.description}
                  onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
                  className={INPUT}
                />
              </div>
              <div>
                <label className={LABEL} htmlFor="case-department">
                  Department
                </label>
                <select
                  id="case-department"
                  value={createForm.departmentId}
                  onChange={(e) => setCreateForm({ ...createForm, departmentId: e.target.value })}
                  className={INPUT}
                >
                  <option value="">No department</option>
                  {departments.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={LABEL}>Documents</label>
                <DocumentMultiPicker selected={createDocs} onChange={setCreateDocs} />
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">Optional. You can add documents while the case is open.</p>
              </div>
              <div className="flex space-x-3 pt-4">
                <button type="button" onClick={() => setShowCreate(false)} className={`flex-1 ${SECONDARY_BTN}`}>
                  Cancel
                </button>
                <button type="submit" disabled={saving} className={`flex-1 ${PRIMARY_BTN}`}>
                  {saving ? 'Opening…' : 'Open case'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {detail && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-6 w-full max-w-3xl max-h-[90vh] overflow-y-auto" role="dialog" aria-label={`Case ${detail.reference}`}>
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-3">
                  {detail.reference} <StatusBadge status={detail.status} />
                </h3>
                <p className="mt-1 text-gray-800 dark:text-gray-200">{detail.title}</p>
                {detail.description && <p className="mt-1 text-sm text-gray-600 dark:text-gray-400 whitespace-pre-wrap">{detail.description}</p>}
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  {detail.departmentName ? `${detail.departmentName} · ` : ''}Opened {day(detail.openedAt)}
                  {detail.openedByName ? ` by ${detail.openedByName}` : ''}
                  {detail.closedAt ? ` · Closed ${day(detail.closedAt)}${detail.closedByName ? ` by ${detail.closedByName}` : ''}` : ''}
                </p>
                {detail.closureNote && <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">Closure note: {detail.closureNote}</p>}
              </div>
              <button onClick={() => setDetail(null)} aria-label="Close this panel" className="p-1 text-gray-500 hover:text-gray-900 dark:hover:text-white">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-6">
              <h4 className="text-sm font-semibold text-gray-900 dark:text-white">
                Documents ({detail.documents.length}
                {detail.documentCount > detail.documents.length ? ` shown of ${detail.documentCount}` : ''})
              </h4>
              {detail.documentCount > detail.documents.length && (
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                  {detail.documentCount - detail.documents.length} more are in the case that you do not have access to open.
                </p>
              )}
              {detailLoading ? (
                <div className="mt-3 flex items-center gap-2 text-sm text-gray-500">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading…
                </div>
              ) : detail.documents.length === 0 ? (
                <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">No documents in this case yet.</p>
              ) : (
                <table className="mt-3 w-full text-sm" data-testid="case-documents">
                  <thead>
                    <tr className="text-left text-xs uppercase text-gray-500">
                      <th className="py-2 pr-3">Document</th>
                      <th className="py-2 pr-3">Retention class</th>
                      <th className="py-2 pr-3">Eligible for disposal</th>
                      <th className="py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                    {detail.documents.map((d) => (
                      <tr key={d.id}>
                        <td className="py-2 pr-3 text-gray-900 dark:text-gray-100">{d.title}</td>
                        <td className="py-2 pr-3 text-gray-600 dark:text-gray-400">{d.retentionClass}</td>
                        <td className="py-2 pr-3 text-gray-600 dark:text-gray-400">{d.disposalEligibleDate ? day(d.disposalEligibleDate) : 'Clock not started'}</td>
                        <td className="py-2 text-right">
                          {detail.status === 'OPEN' && (
                            <button
                              onClick={() => void handleRemove(d)}
                              disabled={saving}
                              aria-label={`Remove ${d.title} from the case`}
                              className="p-1 text-red-600 hover:text-red-800 disabled:opacity-50"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>

            {detail.status === 'OPEN' ? (
              <>
                <div className="mt-6">
                  <label className={LABEL}>Add documents</label>
                  <DocumentMultiPicker selected={addDocs} onChange={setAddDocs} />
                  <button onClick={() => void handleAddDocuments()} disabled={saving || addDocs.length === 0} className={`mt-2 ${PRIMARY_BTN}`}>
                    Add to case
                  </button>
                </div>

                <div className="mt-6 border-t border-gray-200 dark:border-gray-700 pt-4">
                  {closing ? (
                    <div className="space-y-3" role="group" aria-label="Confirm closing the case">
                      <p className="text-sm text-gray-700 dark:text-gray-300">
                        Closing the case starts the retention clock of every document in it whose retention policy is triggered by the case being closed. Documents can no longer be added or removed until you reopen it.
                      </p>
                      <label className={LABEL} htmlFor="case-closure-note">
                        Closure note
                      </label>
                      <textarea
                        id="case-closure-note"
                        rows={2}
                        maxLength={DMS_LIMITS.caseClosureNote}
                        value={closureNote}
                        onChange={(e) => setClosureNote(e.target.value)}
                        className={INPUT}
                        placeholder="Optional: how the matter ended"
                      />
                      <div className="flex gap-3">
                        <button onClick={() => setClosing(false)} disabled={saving} className={SECONDARY_BTN}>
                          Cancel
                        </button>
                        <button onClick={() => void handleClose()} disabled={saving} className={PRIMARY_BTN}>
                          {saving ? 'Closing…' : 'Yes, close the case'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button onClick={() => setClosing(true)} className="flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-800">
                      <Lock className="h-4 w-4" /> Close case
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="mt-6 border-t border-gray-200 dark:border-gray-700 pt-4">
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  Reopening clears the retention clocks this case started. It is not possible once disposal has been authorised for one of its documents.
                </p>
                <button onClick={() => void handleReopen()} disabled={saving} className="mt-2 flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
                  <Unlock className="h-4 w-4" /> Reopen case
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
