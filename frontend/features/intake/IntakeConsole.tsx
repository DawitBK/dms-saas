'use client';

import React, { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle2, FolderInput, Inbox, Loader2, Mail, Pencil, Play, Plus, RotateCcw, Trash2, X, XCircle } from 'lucide-react';
import { apiClient, describeApiError } from '@/shared/lib/apiClient';
import { PaginationControls } from '@/shared/components/ui/PaginationControls';
import { DMS_LIMITS } from '../../shared/lib/limits';

/**
 * Mailbox and watched-folder intake. A source is a place incoming files arrive (a shared mailbox, a scanner's drop folder) together with where
 * they are filed. The system looks at each enabled source every minute and files what it finds as ordinary documents, through the same checks
 * as an upload. A mailbox password is never typed here: the server's owner sets it as an environment variable, and a source only names it.
 */

type Kind = 'FOLDER' | 'MAILBOX';
type Classification = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';

interface Source {
  id: string;
  name: string;
  kind: Kind;
  enabled: boolean;
  departmentId: string;
  departmentCode: string;
  departmentName: string;
  documentTypeId: string;
  documentTypeCode: string;
  documentTypeName: string;
  folderPath: string | null;
  securityClassification: Classification;
  ownerUserId: string;
  ownerName: string;
  config: Record<string, unknown>;
  serverFolder: string | null;
  passwordConfigured: boolean | null;
  missingVariables: string[];
  lastPolledAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  counts: { filed: number; duplicate: number; rejected: number; failed: number };
}

interface Capabilities {
  enabled: boolean;
  folderRootConfigured: boolean;
  mailboxHosts: string[];
  oauthTokenHosts: string[];
  pollSeconds: number;
  stableSeconds: number;
  maxFileMb: number;
  accepted: string[];
}

interface Item {
  id: string;
  name: string;
  status: 'CLAIMED' | 'FILED' | 'DUPLICATE' | 'REJECTED' | 'FAILED';
  reason: string | null;
  attempts: number;
  sizeBytes: number | null;
  documentId: string | null;
  updatedAt: string;
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

interface Option {
  id: string;
  name: string;
  code?: string;
}

interface FolderOption {
  id: string;
  name: string;
  path: string;
  departmentId: string | null;
}

interface PollResult {
  seen: number;
  filed: number;
  duplicates: number;
  rejected: number;
  retried: number;
  skipped: number;
  stopped: string | null;
}

const INPUT = 'w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800 text-gray-900 dark:text-white';
const LABEL = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1';
const HINT = 'mt-1 text-xs text-gray-500 dark:text-gray-400';
const SECONDARY_BTN =
  'px-3 py-1.5 border border-gray-300 dark:border-gray-600 rounded-lg text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50';
const PRIMARY_BTN = 'px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50';
const CLASSIFICATIONS: Classification[] = ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED'];
const ITEMS_PAGE = 15;

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'never');
const size = (bytes: number | null) => (bytes === null ? '' : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

const STATUS_STYLE: Record<Item['status'], string> = {
  FILED: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300',
  DUPLICATE: 'bg-gray-200 text-gray-800 dark:bg-gray-700 dark:text-gray-200',
  REJECTED: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-300',
  FAILED: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
  CLAIMED: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300',
};
const STATUS_LABEL: Record<Item['status'], string> = { FILED: 'Filed', DUPLICATE: 'Duplicate', REJECTED: 'Rejected', FAILED: 'Will retry', CLAIMED: 'In progress' };

interface FormState {
  name: string;
  enabled: boolean;
  departmentId: string;
  documentTypeId: string;
  folderPath: string;
  securityClassification: Classification;
  ownerUserId: string;
  // folder source
  folder: string;
  // mailbox source
  host: string;
  port: string;
  secure: boolean;
  allowSelfSignedCertificate: boolean;
  user: string;
  authMethod: 'PASSWORD' | 'OAUTH2';
  passwordEnv: string;
  oauthTokenUrl: string;
  oauthClientIdEnv: string;
  oauthClientSecretEnv: string;
  oauthRefreshTokenEnv: string;
  oauthScope: string;
  mailbox: string;
}

const EMPTY_FORM: FormState = {
  name: '', enabled: true, departmentId: '', documentTypeId: '', folderPath: '', securityClassification: 'INTERNAL', ownerUserId: '',
  folder: '', host: '', port: '993', secure: true, allowSelfSignedCertificate: false, user: '', authMethod: 'PASSWORD', passwordEnv: 'INTAKE_MAILBOX_', oauthTokenUrl: '', oauthClientIdEnv: 'INTAKE_MAILBOX_', oauthClientSecretEnv: 'INTAKE_MAILBOX_', oauthRefreshTokenEnv: '', oauthScope: '', mailbox: 'INBOX',
};

function formFrom(s: Source): FormState {
  const c = s.config as Record<string, string | number | boolean | undefined>;
  return {
    name: s.name, enabled: s.enabled, departmentId: s.departmentId, documentTypeId: s.documentTypeId, folderPath: s.folderPath ?? '',
    securityClassification: s.securityClassification, ownerUserId: s.ownerUserId,
    folder: String(c.folder ?? ''), host: String(c.host ?? ''), port: String(c.port ?? 993), secure: c.secure !== false,
    allowSelfSignedCertificate: c.allowSelfSignedCertificate === true, user: String(c.user ?? ''),
    authMethod: c.authMethod === 'OAUTH2' ? 'OAUTH2' : 'PASSWORD', passwordEnv: String(c.passwordEnv ?? 'INTAKE_MAILBOX_'),
    oauthTokenUrl: String(c.oauthTokenUrl ?? ''), oauthClientIdEnv: String(c.oauthClientIdEnv ?? 'INTAKE_MAILBOX_'),
    oauthClientSecretEnv: String(c.oauthClientSecretEnv ?? 'INTAKE_MAILBOX_'), oauthRefreshTokenEnv: String(c.oauthRefreshTokenEnv ?? ''), oauthScope: String(c.oauthScope ?? ''),
    mailbox: String(c.mailbox ?? 'INBOX'),
  };
}

export function IntakeConsole() {
  const [sources, setSources] = useState<Source[]>([]);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const [departments, setDepartments] = useState<Option[]>([]);
  const [owners, setOwners] = useState<Option[]>([]);
  const [folders, setFolders] = useState<FolderOption[]>([]);
  const [docTypes, setDocTypes] = useState<Option[]>([]);

  const [editing, setEditing] = useState<{ id: string | null; kind: Kind } | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const [testing, setTesting] = useState<{ source: Source; checks: Check[] | null } | null>(null);
  const [itemsFor, setItemsFor] = useState<Source | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [itemsPage, setItemsPage] = useState(1);
  const [itemsTotalPages, setItemsTotalPages] = useState(1);
  const [itemsStatus, setItemsStatus] = useState('');
  const [itemsLoading, setItemsLoading] = useState(false);

  const load = useCallback(
    () =>
      apiClient<{ data: Source[]; capabilities: Capabilities }>('/intake')
        .then((res) => {
          setSources(res.data ?? []);
          setCaps(res.capabilities ?? null);
        })
        .catch((error: unknown) => toast.error(describeApiError(error, 'Failed to load intake sources')))
        .finally(() => setLoading(false)),
    [],
  );

  useEffect(() => {
    void load();
    // The people and places a source can file into are loaded once.
    apiClient<{ data: Option[] }>('/departments').then((r) => setDepartments(r.data ?? [])).catch(() => setDepartments([]));
    apiClient<{ data: Option[] }>('/intake/owner-candidates').then((r) => setOwners(r.data ?? [])).catch(() => setOwners([]));
    apiClient<{ data: FolderOption[] }>('/folders/tree').then((r) => setFolders(r.data ?? [])).catch(() => setFolders([]));
  }, [load]);

  // The document types offered depend on the department chosen.
  const formDepartment = editing ? form.departmentId : '';
  useEffect(() => {
    if (!formDepartment) return;
    let current = true;
    apiClient<{ data: Option[] }>(`/document-types/for-department?departmentId=${formDepartment}`)
      .then((r) => current && setDocTypes(r.data ?? []))
      .catch(() => current && setDocTypes([]));
    return () => {
      current = false;
    };
  }, [formDepartment]);

  // The status line of every source (last look, last problem, counts) is kept fresh while the panel is open.
  useEffect(() => {
    const timer = setInterval(() => void load(), 20_000);
    return () => clearInterval(timer);
  }, [load]);

  const openCreate = (kind: Kind) => {
    setForm({ ...EMPTY_FORM, port: '993', host: caps?.mailboxHosts[0] ?? '' });
    setEditing({ id: null, kind });
  };
  const openEdit = (s: Source) => {
    setForm(formFrom(s));
    setEditing({ id: s.id, kind: s.kind });
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    const config =
      editing.kind === 'FOLDER'
        ? { folder: form.folder.trim() }
        : {
            host: form.host.trim(), port: Number(form.port), secure: form.secure, allowSelfSignedCertificate: form.allowSelfSignedCertificate,
            user: form.user.trim(), mailbox: form.mailbox.trim() || 'INBOX', authMethod: form.authMethod,
            ...(form.authMethod === 'OAUTH2'
              ? {
                  oauthTokenUrl: form.oauthTokenUrl.trim(), oauthClientIdEnv: form.oauthClientIdEnv.trim(), oauthClientSecretEnv: form.oauthClientSecretEnv.trim(),
                  ...(form.oauthRefreshTokenEnv.trim() ? { oauthRefreshTokenEnv: form.oauthRefreshTokenEnv.trim() } : {}),
                  ...(form.oauthScope.trim() ? { oauthScope: form.oauthScope.trim() } : {}),
                }
              : { passwordEnv: form.passwordEnv.trim() }),
          };
    const body = {
      name: form.name.trim(), enabled: form.enabled, departmentId: form.departmentId, documentTypeId: form.documentTypeId,
      folderPath: form.folderPath || null, securityClassification: form.securityClassification,
      ...(form.ownerUserId ? { ownerUserId: form.ownerUserId } : {}), config,
    };
    setSaving(true);
    try {
      if (editing.id) await apiClient(`/intake/${editing.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      else await apiClient('/intake', { method: 'POST', body: JSON.stringify({ ...body, kind: editing.kind }) });
      toast.success(editing.id ? 'Source saved' : 'Source added');
      setEditing(null);
      await load();
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to save the source'));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (s: Source) => {
    setBusy(s.id);
    try {
      await apiClient(`/intake/${s.id}`, { method: 'PATCH', body: JSON.stringify({ enabled: !s.enabled }) });
      await load();
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to change the source'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (s: Source) => {
    if (!window.confirm(`Remove "${s.name}"? Documents it already filed stay where they are; its history of received items is removed.`)) return;
    setBusy(s.id);
    try {
      await apiClient(`/intake/${s.id}`, { method: 'DELETE' });
      toast.success('Source removed');
      await load();
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to remove the source'));
    } finally {
      setBusy(null);
    }
  };

  const runTest = async (s: Source) => {
    setTesting({ source: s, checks: null });
    try {
      const res = await apiClient<{ data: { ok: boolean; checks: Check[] } }>(`/intake/${s.id}/test`, { method: 'POST' });
      setTesting({ source: s, checks: res.data.checks });
    } catch (error) {
      setTesting(null);
      toast.error(describeApiError(error, 'The test could not be run'));
    }
  };

  const pollNow = async (s: Source) => {
    setBusy(s.id);
    try {
      const res = await apiClient<{ data: PollResult }>(`/intake/${s.id}/poll`, { method: 'POST' });
      const r = res.data;
      if (r.stopped) toast.error(`Stopped: ${r.stopped}`);
      else if (r.seen === 0) toast.success('Nothing new to file');
      else toast.success(`Filed ${r.filed}${r.duplicates ? `, ${r.duplicates} duplicate${r.duplicates > 1 ? 's' : ''}` : ''}${r.rejected ? `, ${r.rejected} rejected` : ''}`);
      await load();
    } catch (error) {
      toast.error(describeApiError(error, 'Failed to check the source'));
    } finally {
      setBusy(null);
    }
  };

  const loadItems = useCallback((s: Source, page: number, status: string) => {
    setItemsLoading(true);
    return apiClient<{ data: Item[]; meta: { totalPages: number } }>(
      `/intake/${s.id}/items?page=${page}&limit=${ITEMS_PAGE}${status ? `&status=${status}` : ''}`,
    )
      .then((res) => {
        setItems(res.data ?? []);
        setItemsTotalPages(res.meta?.totalPages ?? 1);
      })
      .catch((error: unknown) => toast.error(describeApiError(error, 'Failed to load the received items')))
      .finally(() => setItemsLoading(false));
  }, []);

  const showItems = (s: Source) => {
    setItemsFor(s);
    setItemsPage(1);
    setItemsStatus('');
    void loadItems(s, 1, '');
  };

  const tryAgain = async (s: Source, item: Item) => {
    try {
      await apiClient(`/intake/${s.id}/items/${item.id}`, { method: 'DELETE' });
      toast.success('Ready to try again: put the file back in the folder, or mark the message unread');
      await loadItems(s, itemsPage, itemsStatus);
      await load();
    } catch (error) {
      toast.error(describeApiError(error, 'Could not make the item ready to try again'));
    }
  };

  const folderOptions = folders.filter((f) => !f.departmentId || f.departmentId === form.departmentId);
  const folderUnavailable = editing?.kind === 'FOLDER' && caps !== null && !caps.folderRootConfigured;
  const mailUnavailable = editing?.kind === 'MAILBOX' && caps !== null && caps.mailboxHosts.length === 0;

  return (
    <div className="bg-white dark:bg-gray-900 rounded-lg border border-gray-200 dark:border-gray-700" data-testid="intake-console">
      <div className="p-6 border-b border-gray-200 dark:border-gray-700">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-semibold text-gray-900 dark:text-white flex items-center space-x-2">
              <Inbox className="h-5 w-5" />
              <span>Mailbox and folder intake</span>
            </h2>
            <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
              Files that arrive in a shared mailbox or a scanner&apos;s folder are filed as documents automatically, with the same virus scan, type and size checks as an upload.
              {caps && ` The system looks every ${caps.pollSeconds} seconds. Accepted: ${caps.accepted.join(', ')}; up to ${caps.maxFileMb} MB each.`}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            <button onClick={() => openCreate('FOLDER')} className="flex items-center space-x-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">
              <FolderInput className="h-4 w-4" />
              <span>Add folder</span>
            </button>
            <button onClick={() => openCreate('MAILBOX')} className="flex items-center space-x-2 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700">
              <Mail className="h-4 w-4" />
              <span>Add mailbox</span>
            </button>
          </div>
        </div>
        {caps && !caps.enabled && (
          <p className="mt-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-sm text-amber-800 dark:text-amber-300" data-testid="intake-disabled">
            Intake is switched off on this server, so nothing is being collected. Whoever runs the server switches it on (INTAKE_ENABLED).
          </p>
        )}
        {caps && caps.enabled && !caps.folderRootConfigured && caps.mailboxHosts.length === 0 && (
          <p className="mt-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
            This server has no intake folder and no allowed mail server set up yet, so no source can be added. Whoever runs the server sets INTAKE_FOLDER_ROOT and INTAKE_MAILBOX_HOSTS.
          </p>
        )}
      </div>

      <div className="p-6">
        {loading ? (
          <div className="flex items-center justify-center h-40">
            <Loader2 className="h-6 w-6 animate-spin text-blue-600" />
          </div>
        ) : sources.length === 0 ? (
          <div className="text-center py-12">
            <Inbox className="h-12 w-12 text-gray-400 mx-auto mb-3" />
            <p className="text-gray-600 dark:text-gray-400 font-medium">No intake sources yet</p>
            <p className="text-gray-500 text-sm mt-1">Add a folder for a scanner, or a mailbox that receives invoices or letters.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {sources.map((s) => (
              <div key={s.id} className="border border-gray-200 dark:border-gray-700 rounded-lg p-4" data-testid="intake-source">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      {s.kind === 'FOLDER' ? <FolderInput className="h-4 w-4 text-gray-500" /> : <Mail className="h-4 w-4 text-gray-500" />}
                      <span className="font-medium text-gray-900 dark:text-white">{s.name}</span>
                      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${s.enabled ? 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300' : 'bg-gray-200 text-gray-700 dark:bg-gray-700 dark:text-gray-300'}`}>
                        {s.enabled ? 'On' : 'Off'}
                      </span>
                    </div>
                    <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
                      {s.kind === 'FOLDER' ? (
                        <>
                          Folder <code className="break-all">{s.serverFolder ?? String(s.config.folder ?? '')}</code>
                        </>
                      ) : (
                        <>
                          Mailbox <strong>{String(s.config.user ?? '')}</strong> on {String(s.config.host ?? '')} ({String(s.config.mailbox ?? 'INBOX')})
                          {s.passwordConfigured === false && (
                            <span className="ml-2 text-amber-700 dark:text-amber-400">The server has no value for {(s.missingVariables ?? []).join(', ')} yet.</span>
                          )}
                        </>
                      )}
                    </p>
                    <p className="text-sm text-gray-600 dark:text-gray-400">
                      Filed into <strong>{s.departmentName}</strong> as <strong>{s.documentTypeName}</strong>
                      {s.folderPath ? ` in ${s.folderPath}` : ''}, {s.securityClassification.toLowerCase()}, by {s.ownerName}.
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      Last looked: {when(s.lastPolledAt)}. Filed {s.counts.filed}
                      {s.counts.duplicate > 0 && `, duplicates ${s.counts.duplicate}`}
                      {s.counts.rejected > 0 && `, rejected ${s.counts.rejected}`}
                      {s.counts.failed > 0 && `, waiting to retry ${s.counts.failed}`}.
                    </p>
                    {s.lastError && (
                      <p className="mt-2 rounded-lg bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm text-red-800 dark:text-red-300" role="alert" data-testid="intake-error">
                        <strong>Needs attention</strong> (since {when(s.lastErrorAt)}): {s.lastError}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button onClick={() => void toggle(s)} disabled={busy === s.id} className={SECONDARY_BTN}>
                      {s.enabled ? 'Switch off' : 'Switch on'}
                    </button>
                    <button onClick={() => void runTest(s)} disabled={busy === s.id} className={SECONDARY_BTN}>
                      Test
                    </button>
                    <button onClick={() => void pollNow(s)} disabled={busy === s.id || !caps?.enabled} className={`${SECONDARY_BTN} inline-flex items-center gap-1`}>
                      {busy === s.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                      Check now
                    </button>
                    <button onClick={() => showItems(s)} className={SECONDARY_BTN}>
                      Received
                    </button>
                    <button onClick={() => openEdit(s)} aria-label={`Edit ${s.name}`} className={SECONDARY_BTN}>
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button onClick={() => void remove(s)} disabled={busy === s.id} aria-label={`Remove ${s.name}`} className={`${SECONDARY_BTN} text-red-700 dark:text-red-400`}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {editing && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-6 w-full max-w-xl max-h-[90vh] overflow-y-auto" role="dialog" aria-label={editing.id ? 'Edit source' : editing.kind === 'FOLDER' ? 'Add folder' : 'Add mailbox'}>
            <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
              {editing.id ? 'Edit source' : editing.kind === 'FOLDER' ? 'Add a watched folder' : 'Add a mailbox'}
            </h3>
            {(folderUnavailable || mailUnavailable) && (
              <p className="mb-4 rounded-lg bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
                {folderUnavailable ? 'This server has no intake folder set up (INTAKE_FOLDER_ROOT).' : 'This server has no allowed mail server set up (INTAKE_MAILBOX_HOSTS).'}
              </p>
            )}
            <form onSubmit={save} className="space-y-4">
              <div>
                <label className={LABEL} htmlFor="intake-name">
                  Name *
                </label>
                <input id="intake-name" required maxLength={DMS_LIMITS.intakeSourceName} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={INPUT} />
              </div>

              {editing.kind === 'FOLDER' ? (
                <div>
                  <label className={LABEL} htmlFor="intake-folder">
                    Folder name *
                  </label>
                  <input
                    id="intake-folder"
                    required
                    maxLength={DMS_LIMITS.intakeFolderName}
                    value={form.folder}
                    onChange={(e) => setForm({ ...form, folder: e.target.value })}
                    placeholder="hr-scans"
                    className={INPUT}
                  />
                  <p className={HINT}>
                    A name, not a path: letters, digits, spaces, dots, dashes and underscores, up to three parts such as <code>scans/hr</code>. The folder is made for you inside this
                    organisation&apos;s intake folder on the server; people or the scanner then put files in it.
                  </p>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-3">
                    <div className="col-span-2">
                      <label className={LABEL} htmlFor="intake-host">
                        Mail server *
                      </label>
                      {caps && caps.mailboxHosts.length > 0 ? (
                        <select id="intake-host" required value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} className={INPUT}>
                          {!caps.mailboxHosts.includes(form.host) && <option value={form.host}>{form.host || 'Choose…'}</option>}
                          {caps.mailboxHosts.map((h) => (
                            <option key={h} value={h}>
                              {h}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input id="intake-host" required maxLength={DMS_LIMITS.intakeHost} value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} className={INPUT} />
                      )}
                    </div>
                    <div>
                      <label className={LABEL} htmlFor="intake-port">
                        Port
                      </label>
                      <input id="intake-port" type="number" min={1} max={65535} value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} className={INPUT} />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={LABEL} htmlFor="intake-user">
                        Mailbox user *
                      </label>
                      <input id="intake-user" required maxLength={DMS_LIMITS.intakeMailUser} value={form.user} onChange={(e) => setForm({ ...form, user: e.target.value })} className={INPUT} />
                    </div>
                    <div>
                      <label className={LABEL} htmlFor="intake-mailbox">
                        Folder in the mailbox
                      </label>
                      <input id="intake-mailbox" maxLength={DMS_LIMITS.intakeMailFolder} value={form.mailbox} onChange={(e) => setForm({ ...form, mailbox: e.target.value })} className={INPUT} />
                    </div>
                  </div>
                  <div>
                    <label className={LABEL} htmlFor="intake-auth-method">
                      How the system signs in
                    </label>
                    <select
                      id="intake-auth-method"
                      value={form.authMethod}
                      onChange={(e) => setForm({ ...form, authMethod: e.target.value as FormState['authMethod'] })}
                      className={INPUT}
                    >
                      <option value="PASSWORD">A mailbox password</option>
                      <option value="OAUTH2" disabled={!caps || caps.oauthTokenHosts.length === 0}>
                        An access token (Microsoft 365, Gmail){caps && caps.oauthTokenHosts.length === 0 ? ' - not set up on this server' : ''}
                      </option>
                    </select>
                  </div>
                  {form.authMethod === 'PASSWORD' ? (
                    <div>
                      <label className={LABEL} htmlFor="intake-password-env">
                        Password variable *
                      </label>
                      <input
                        id="intake-password-env"
                        required
                        maxLength={DMS_LIMITS.intakePasswordEnv}
                        pattern="INTAKE_MAILBOX_[A-Z0-9_]{1,80}"
                        title="Must start with INTAKE_MAILBOX_ and use capital letters, digits and underscores"
                        value={form.passwordEnv}
                        onChange={(e) => setForm({ ...form, passwordEnv: e.target.value.toUpperCase() })}
                        className={INPUT}
                      />
                      <p className={HINT}>
                        The password is never typed here. Whoever runs the server sets it as an environment variable with this name (it must start with <code>INTAKE_MAILBOX_</code>) and
                        restarts the service. &ldquo;Test&rdquo; tells you whether it is set.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-3 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
                      <div>
                        <label className={LABEL} htmlFor="intake-oauth-url">
                          Token address *
                        </label>
                        {caps && caps.oauthTokenHosts.length > 0 && (
                          <p className={HINT}>
                            This system may only ask {caps.oauthTokenHosts.join(', ')} for a token. Microsoft 365: https://login.microsoftonline.com/&lt;directory id&gt;/oauth2/v2.0/token. Gmail: https://oauth2.googleapis.com/token.
                          </p>
                        )}
                        <input
                          id="intake-oauth-url"
                          required
                          type="url"
                          maxLength={DMS_LIMITS.intakeOauthTokenUrl}
                          value={form.oauthTokenUrl}
                          onChange={(e) => setForm({ ...form, oauthTokenUrl: e.target.value })}
                          className={INPUT}
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        {(
                          [
                            ['oauthClientIdEnv', 'intake-oauth-id', 'Client id variable *', true],
                            ['oauthClientSecretEnv', 'intake-oauth-secret', 'Client secret variable *', true],
                          ] as const
                        ).map(([key, id, label, required]) => (
                          <div key={key}>
                            <label className={LABEL} htmlFor={id}>
                              {label}
                            </label>
                            <input
                              id={id}
                              required={required}
                              maxLength={DMS_LIMITS.intakePasswordEnv}
                              pattern="INTAKE_MAILBOX_[A-Z0-9_]{1,80}"
                              title="Must start with INTAKE_MAILBOX_ and use capital letters, digits and underscores"
                              value={form[key]}
                              onChange={(e) => setForm({ ...form, [key]: e.target.value.toUpperCase() })}
                              className={INPUT}
                            />
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label className={LABEL} htmlFor="intake-oauth-refresh">
                            Refresh token variable
                          </label>
                          <input
                            id="intake-oauth-refresh"
                            maxLength={DMS_LIMITS.intakePasswordEnv}
                            pattern="INTAKE_MAILBOX_[A-Z0-9_]{1,80}"
                            title="Leave empty for a service identity; otherwise INTAKE_MAILBOX_ followed by capital letters, digits and underscores"
                            value={form.oauthRefreshTokenEnv}
                            onChange={(e) => setForm({ ...form, oauthRefreshTokenEnv: e.target.value.toUpperCase() })}
                            className={INPUT}
                          />
                        </div>
                        <div>
                          <label className={LABEL} htmlFor="intake-oauth-scope">
                            Scope
                          </label>
                          <input
                            id="intake-oauth-scope"
                            maxLength={DMS_LIMITS.intakeOauthScope}
                            value={form.oauthScope}
                            onChange={(e) => setForm({ ...form, oauthScope: e.target.value })}
                            className={INPUT}
                          />
                        </div>
                      </div>
                      <p className={HINT}>
                        Nothing secret is typed here: whoever runs the server sets each variable (names start with <code>INTAKE_MAILBOX_</code>) and restarts the service. Leave the refresh token
                        empty for a service identity (Microsoft 365 application access; scope <code>https://outlook.office365.com/.default</code>); fill it in for a mailbox someone consented to (Gmail).
                        &ldquo;Test&rdquo; tells you whether the variables are set and the token server accepts them.
                      </p>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-6">
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                      <input type="checkbox" checked={form.secure} onChange={(e) => setForm({ ...form, secure: e.target.checked })} />
                      Encrypted connection (TLS)
                    </label>
                    <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                      <input type="checkbox" checked={form.allowSelfSignedCertificate} onChange={(e) => setForm({ ...form, allowSelfSignedCertificate: e.target.checked })} />
                      Accept a self-signed certificate
                    </label>
                  </div>
                  {form.allowSelfSignedCertificate && (
                    <p className="text-xs text-amber-700 dark:text-amber-400">Only for your own trusted mail server: it stops the system checking who it is talking to.</p>
                  )}
                </>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL} htmlFor="intake-department">
                    Department *
                  </label>
                  <select
                    id="intake-department"
                    required
                    value={form.departmentId}
                    onChange={(e) => setForm({ ...form, departmentId: e.target.value, documentTypeId: '', folderPath: '' })}
                    className={INPUT}
                  >
                    <option value="">Choose…</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={LABEL} htmlFor="intake-type">
                    Document type *
                  </label>
                  <select
                    id="intake-type"
                    required
                    value={form.documentTypeId}
                    onChange={(e) => setForm({ ...form, documentTypeId: e.target.value })}
                    disabled={!form.departmentId}
                    className={INPUT}
                  >
                    <option value="">{form.departmentId ? 'Choose…' : 'Choose a department first'}</option>
                    {docTypes.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL} htmlFor="intake-folderpath">
                    Document folder
                  </label>
                  <select id="intake-folderpath" value={form.folderPath} onChange={(e) => setForm({ ...form, folderPath: e.target.value })} disabled={!form.departmentId} className={INPUT}>
                    <option value="">Department default</option>
                    {folderOptions.map((f) => (
                      <option key={f.id} value={f.path}>
                        {f.path}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={LABEL} htmlFor="intake-classification">
                    Classification
                  </label>
                  <select
                    id="intake-classification"
                    value={form.securityClassification}
                    onChange={(e) => setForm({ ...form, securityClassification: e.target.value as Classification })}
                    className={INPUT}
                  >
                    {CLASSIFICATIONS.map((c) => (
                      <option key={c} value={c}>
                        {c.charAt(0) + c.slice(1).toLowerCase()}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label className={LABEL} htmlFor="intake-owner">
                  Filed as
                </label>
                <select id="intake-owner" value={form.ownerUserId} onChange={(e) => setForm({ ...form, ownerUserId: e.target.value })} className={INPUT}>
                  <option value="">{editing.id ? 'Keep the current account' : 'Me'}</option>
                  {owners.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
                <p className={HINT}>The documents are filed as this account, which must be allowed to upload into the department. They appear in that person&apos;s documents.</p>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
                Switched on
              </label>
              <div className="flex space-x-3 pt-2">
                <button type="button" onClick={() => setEditing(null)} className={`flex-1 ${SECONDARY_BTN} py-2`}>
                  Cancel
                </button>
                <button type="submit" disabled={saving || folderUnavailable || mailUnavailable} className={`flex-1 ${PRIMARY_BTN}`}>
                  {saving ? 'Saving…' : editing.id ? 'Save' : 'Add source'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {testing && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-6 w-full max-w-lg" role="dialog" aria-label="Test result">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Test: {testing.source.name}</h3>
              <button onClick={() => setTesting(null)} aria-label="Close" className="text-gray-500 hover:text-gray-700">
                <X className="h-5 w-5" />
              </button>
            </div>
            {testing.checks === null ? (
              <div className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400">
                <Loader2 className="h-4 w-4 animate-spin" /> Checking…
              </div>
            ) : (
              <ul className="space-y-3" data-testid="intake-test-results">
                {testing.checks.map((c) => (
                  <li key={c.name} className="flex items-start gap-2 text-sm">
                    {c.ok ? <CheckCircle2 className="h-4 w-4 mt-0.5 shrink-0 text-green-600" /> : <XCircle className="h-4 w-4 mt-0.5 shrink-0 text-red-600" />}
                    <span className="text-gray-800 dark:text-gray-200">
                      <strong>{c.name}.</strong> {c.detail}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {itemsFor && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-900 rounded-lg p-6 w-full max-w-4xl max-h-[90vh] overflow-y-auto" role="dialog" aria-label="Received items">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white">Received by {itemsFor.name}</h3>
              <button onClick={() => setItemsFor(null)} aria-label="Close" className="text-gray-500 hover:text-gray-700">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="mb-3 flex items-center gap-3">
              <select
                aria-label="Filter by status"
                value={itemsStatus}
                onChange={(e) => {
                  setItemsStatus(e.target.value);
                  setItemsPage(1);
                  void loadItems(itemsFor, 1, e.target.value);
                }}
                className={`${INPUT} sm:w-48`}
              >
                <option value="">All</option>
                <option value="FILED">Filed</option>
                <option value="DUPLICATE">Duplicates</option>
                <option value="REJECTED">Rejected</option>
                <option value="FAILED">Will retry</option>
              </select>
              {itemsLoading && <Loader2 className="h-4 w-4 animate-spin text-blue-600" />}
            </div>
            {items.length === 0 && !itemsLoading ? (
              <p className="py-8 text-center text-sm text-gray-500">Nothing received yet.</p>
            ) : (
              <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
                <table className="w-full" data-testid="intake-items">
                  <thead className="bg-gray-50 dark:bg-gray-800">
                    <tr>
                      {['Item', 'Result', 'Size', 'When', ''].map((h) => (
                        <th key={h} className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
                    {items.map((i) => (
                      <tr key={i.id}>
                        <td className="px-4 py-3 text-sm text-gray-900 dark:text-gray-100">
                          {i.documentId ? (
                            <a href={`/dashboard/documents/${i.documentId}`} className="text-blue-600 hover:underline dark:text-blue-400">
                              {i.name}
                            </a>
                          ) : (
                            i.name
                          )}
                          {i.reason && <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{i.reason}</div>}
                        </td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_STYLE[i.status]}`}>{STATUS_LABEL[i.status]}</span>
                        </td>
                        <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{size(i.sizeBytes)}</td>
                        <td className="px-4 py-3 text-sm text-gray-600 dark:text-gray-400">{when(i.updatedAt)}</td>
                        <td className="px-4 py-3 text-right">
                          {(i.status === 'REJECTED' || i.status === 'FAILED') && (
                            <button onClick={() => void tryAgain(itemsFor, i)} className={`${SECONDARY_BTN} inline-flex items-center gap-1`}>
                              <RotateCcw className="h-3.5 w-3.5" /> Try again
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {itemsTotalPages > 1 && (
                  <PaginationControls
                    page={itemsPage}
                    onPageChange={(p) => {
                      setItemsPage(p);
                      void loadItems(itemsFor, p, itemsStatus);
                    }}
                    hasPrevious={itemsPage > 1}
                    hasNext={itemsPage < itemsTotalPages}
                    totalPages={itemsTotalPages}
                  />
                )}
              </div>
            )}
            <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">
              &ldquo;Try again&rdquo; forgets a rejected item so the same file, put back in the folder (or the same message, marked unread), is looked at afresh. Filed items cannot be
              forgotten: that would let the same document be filed twice.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
