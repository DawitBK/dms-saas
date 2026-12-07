// Legacy workflow engine (modules/workflow): separation of duties and tenant
// ownership of the document type a definition is keyed to.

const mockWorkflowTask = { findByPk: jest.fn(), create: jest.fn() };
const mockWorkflowDocumentType = { findOne: jest.fn(), findByPk: jest.fn() };
const mockWorkflowDefinition = { create: jest.fn(), findOne: jest.fn() };

jest.mock('../src/infrastructure/database/index.js', () => ({
  AclEntry: { findOrCreate: jest.fn() },
  Document: { findByPk: jest.fn(), update: jest.fn() },
  DocumentType: mockWorkflowDocumentType,
  OutboxEvent: { create: jest.fn() },
  WorkflowDefinition: mockWorkflowDefinition,
  WorkflowInstance: { create: jest.fn(), update: jest.fn() },
  WorkflowTask: mockWorkflowTask,
}));
jest.mock('../src/modules/audit/audit.service.js', () => ({ writeAuditLog: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/shared/transaction.js', () => ({ runInTransaction: (fn: (tx: unknown) => unknown) => fn({}) }));
jest.mock('../src/modules/documents/DocumentStateMachine.js', () => ({ validateTransition: jest.fn() }));
jest.mock('../src/core/logger.js', () => ({ logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() } }));

let processTaskDecision: typeof import('../src/modules/workflow/workflow.service.js').processTaskDecision;
let createWorkflowDefinition: typeof import('../src/modules/workflow/workflow.service.js').createWorkflowDefinition;
let updateWorkflowDefinition: typeof import('../src/modules/workflow/workflow.service.js').updateWorkflowDefinition;
let startWorkflow: typeof import('../src/modules/workflow/workflow.service.js').startWorkflow;
beforeAll(async () => {
  ({ processTaskDecision, createWorkflowDefinition, updateWorkflowDefinition, startWorkflow } = await import('../src/modules/workflow/workflow.service.js'));
});

const TASK_ID = '00000000-0000-4000-8000-0000000000a1';
const DOC_TYPE = '00000000-0000-4000-8000-0000000000d1';

function taskFor(opts: { initiatedById: string; ownerId: string }) {
  return {
    id: TASK_ID, status: 'PENDING', assignedToUserId: null, assignedToRole: 'DEPT_MANAGER', stageNumber: 1,
    workflowInstanceId: 'inst-1',
    update: jest.fn().mockResolvedValue(undefined),
    workflowInstance: {
      initiatedById: opts.initiatedById, documentId: 'doc-1',
      document: { ownerId: opts.ownerId, status: 'IN_REVIEW', tenantId: 't1', documentTypeId: DOC_TYPE },
      workflowDefinition: { definition: JSON.stringify({ stages: [{ stageNumber: 1, name: 'A', assignedRole: 'DEPT_MANAGER', slaDurationHours: 8, slaBusinessHoursOnly: false }] }) },
    },
  };
}

beforeEach(() => jest.clearAllMocks());

describe('processTaskDecision — no self-approval', () => {
  it('refuses the person who started the workflow', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'me', ownerId: 'someone' }));
    await expect(processTaskDecision(TASK_ID, 'me', 'APPROVED', undefined, 't1', ['DEPT_MANAGER']))
      .rejects.toMatchObject({ statusCode: 403, code: 'ERR-SELF-APPROVAL' });
  });

  it('refuses the document owner', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'someone', ownerId: 'me' }));
    await expect(processTaskDecision(TASK_ID, 'me', 'APPROVED', undefined, 't1', ['DEPT_MANAGER']))
      .rejects.toMatchObject({ code: 'ERR-SELF-APPROVAL' });
  });

  it('lets an independent assignee decide', async () => {
    const task = taskFor({ initiatedById: 'someone', ownerId: 'owner' });
    mockWorkflowTask.findByPk.mockResolvedValue(task);
    mockWorkflowDocumentType.findByPk.mockResolvedValue({ requiresSignature: false });
    await expect(processTaskDecision(TASK_ID, 'approver', 'REJECTED', 'no', 't1', ['DEPT_MANAGER'])).resolves.toEqual({ success: true });
    expect(task.update).toHaveBeenCalled();
  });
});

describe('workflow definitions — the document type must belong to the tenant', () => {
  const body = { name: 'Flow', version: '1', definition: '{}', documentTypeId: DOC_TYPE };

  it('refuses to create a definition keyed to another tenant\'s document type', async () => {
    mockWorkflowDocumentType.findOne.mockResolvedValue(null);
    await expect(createWorkflowDefinition(body, 'u', 't1')).rejects.toMatchObject({ statusCode: 422, code: 'ERR-DOCTYPE-NOT-FOUND' });
    expect(mockWorkflowDefinition.create).not.toHaveBeenCalled();
    expect(mockWorkflowDocumentType.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: DOC_TYPE, tenantId: 't1' } }));
  });

  it('creates one for a type in the tenant, and for a tenant-wide definition (no type)', async () => {
    mockWorkflowDocumentType.findOne.mockResolvedValue({ id: DOC_TYPE });
    mockWorkflowDefinition.create.mockResolvedValue({ id: 'def-1', name: 'Flow', version: '1' });
    await expect(createWorkflowDefinition(body, 'u', 't1')).resolves.toMatchObject({ id: 'def-1' });
    await expect(createWorkflowDefinition({ ...body, documentTypeId: null }, 'u', 't1')).resolves.toMatchObject({ id: 'def-1' });
  });

  it('refuses to re-key an existing definition onto another tenant\'s type', async () => {
    mockWorkflowDefinition.findOne.mockResolvedValue({ id: 'def-1', name: 'Flow', version: '1', update: jest.fn() });
    mockWorkflowDocumentType.findOne.mockResolvedValue(null);
    await expect(updateWorkflowDefinition('def-1', { documentTypeId: DOC_TYPE }, 'u', 't1'))
      .rejects.toMatchObject({ code: 'ERR-DOCTYPE-NOT-FOUND' });
  });
});

// 2026-12-03: the platform administrator is above the workflow rules (owner decision, final). processTaskDecision takes ids, not a user object, so it asks
// whether THIS REQUEST is the platform administrator's (the flag tenantContext stamps); a worker or a script, which has no request, never is.
describe('processTaskDecision — the platform administrator', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { requestContextStore } = require('../src/shared/requestContext.js') as typeof import('../src/shared/requestContext.js');
  const asRequest = <T>(isPlatformAdmin: boolean, fn: () => T): T =>
    requestContextStore.run({ correlationId: 'c1', actorIsPlatformAdmin: isPlatformAdmin }, fn);
  const code = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string }) => e?.code ?? 'unknown error');

  it('may decide the task of a workflow it started or whose document it owns', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'me', ownerId: 'me' }));
    expect(await asRequest(true, () => code(processTaskDecision(TASK_ID, 'me', 'APPROVED', undefined, 't1', ['DEPT_MANAGER'])))).not.toBe('ERR-SELF-APPROVAL');
  });

  it('may decide a task assigned to a role it does not hold', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'someone', ownerId: 'someone-else' }));
    expect(await asRequest(true, () => code(processTaskDecision(TASK_ID, 'pa', 'APPROVED', undefined, 't1', ['SOMETHING_ELSE'])))).not.toBe('AUTHZ_NOT_ASSIGNED');
  });

  it('is not the same as anybody else: another user in a request is refused both', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'me', ownerId: 'me' }));
    expect(await asRequest(false, () => code(processTaskDecision(TASK_ID, 'me', 'APPROVED', undefined, 't1', ['DEPT_MANAGER'])))).toBe('ERR-SELF-APPROVAL');
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'someone', ownerId: 'someone-else' }));
    expect(await asRequest(false, () => code(processTaskDecision(TASK_ID, 'pa', 'APPROVED', undefined, 't1', ['SOMETHING_ELSE'])))).toBe('AUTHZ_NOT_ASSIGNED');
  });

  it('is not given to work that runs outside a request', async () => {
    mockWorkflowTask.findByPk.mockResolvedValue(taskFor({ initiatedById: 'me', ownerId: 'me' }));
    expect(await code(processTaskDecision(TASK_ID, 'me', 'APPROVED', undefined, 't1', ['DEPT_MANAGER']))).toBe('ERR-SELF-APPROVAL');
  });
});

describe('startWorkflow — never claims a start that did not happen, never crosses tenants', () => {
  const { Document } = jest.requireMock('../src/infrastructure/database/index.js') as { Document: { findByPk: jest.Mock } };

  it('answers 422 when the document type has no active default workflow (it used to return null, shown as 201)', async () => {
    Document.findByPk.mockResolvedValue({ id: 'doc-1', tenantId: 't1', status: 'DRAFT', documentType: { code: 'X', workflowDefinitions: [] } });
    await expect(startWorkflow('doc-1', 'u1', 't1')).rejects.toMatchObject({ statusCode: 422, code: 'ERR-WORKFLOW-NO-DEFINITION' });
  });

  it("treats another tenant's document as not found", async () => {
    Document.findByPk.mockResolvedValue({ id: 'doc-1', tenantId: 'other', status: 'DRAFT', documentType: { workflowDefinitions: [{ id: 'd' }] } });
    await expect(startWorkflow('doc-1', 'u1', 't1')).rejects.toMatchObject({ statusCode: 404, code: 'ERR-DOCUMENT-NOT-FOUND' });
  });
});
