jest.mock('../../../src/modules/organization/public', () => ({
  listAccountOrganizationSummaries: jest.fn(), listDesignTeams: jest.fn(),
}));
const organization = require('../../../src/modules/organization/public');
const { resolveIdeaScope, allowedIdeaActions, canReadIdea, getIdeaOptions } = require('../../../src/modules/design/services/ideaAccess.service');

const task = { requestedByAccountId: 'seller', ownerTeamId: 'sales', designTeamId: 'design',
  status: 'REQUESTED', assignedDesignerId: 'worker', submittedBy: 'worker' };
const team = (id, ...permissions) => ({ scopeType: 'team', scopeId: id, permissions });
const auth = (accountId, ...scopes) => ({ accountId, scopes });
const seller = auth('seller', team('sales', 'DESIGN:IDEA_REQUEST'));
const designer = auth('worker', team('design', 'DESIGN:WORK', 'DESIGN:READ'));
const membership = id => ({ team: { id, name: id, status: 'active' } });
beforeEach(() => {
  organization.listAccountOrganizationSummaries.mockImplementation(async ([id]) =>
    [membership(id === 'worker' ? 'design' : 'sales')]);
  organization.listDesignTeams.mockResolvedValue([membership('design').team]);
});

test('creation uses live memberships, requester keeps their own brief after moving teams', async () => {
  expect(await getIdeaOptions(seller)).toEqual({ ownerTeams: [{ id: 'sales', name: 'sales' }],
    designTeams: [{ id: 'design', name: 'design' }], canCreate: true });
  organization.listAccountOrganizationSummaries.mockResolvedValue([]);
  expect((await getIdeaOptions(seller)).canCreate).toBe(false);
  const scope = await resolveIdeaScope(seller);
  expect(allowedIdeaActions(task, seller, scope)).toEqual(['EDIT', 'CANCEL']);
  expect(canReadIdea({ ...task, requestedByAccountId: 'seller2' }, scope)).toBe(false);
});

test('a shop-only permission cannot enumerate design teams', async () => {
  const shop = auth('shop', { scopeType: 'shop', scopeId: 'shop', permissions: ['DESIGN:IDEA_REQUEST'] });
  expect(await getIdeaOptions(shop)).toEqual({ canCreate: false, ownerTeams: [], designTeams: [] });
});

test('owner team access and design review grants are independent and additive', async () => {
  const lead = auth('lead', team('sales', 'DESIGN:IDEA_TEAM_READ'), team('design', 'DESIGN:REVIEW'));
  const scope = await resolveIdeaScope(lead);
  expect(canReadIdea({ ...task, designTeamId: 'elsewhere' }, scope)).toBe(true);
  expect(canReadIdea({ ...task, ownerTeamId: 'other', designTeamId: 'elsewhere' }, scope)).toBe(false);
  expect(allowedIdeaActions({ ...task, status: 'SUBMITTED' }, lead, scope)).toEqual(['APPROVE', 'REJECT']);
  const admin = { accountId: 'worker', permissions: ['DESIGN:WRITE'] };
  const adminScope = await resolveIdeaScope(admin);
  expect(allowedIdeaActions(task, admin, adminScope)).not.toContain('ASSIGN');
  expect(allowedIdeaActions({ ...task, status: 'SUBMITTED' }, admin, adminScope)).not.toContain('APPROVE');
});

test('legacy own-scope designers only work their assigned Ideas in a current team', async () => {
  const actor = auth('worker', { scopeType: 'own', scopeId: null, permissions: ['DESIGN:WORK', 'DESIGN:READ'] });
  const scope = await resolveIdeaScope(actor);
  expect(allowedIdeaActions({ ...task, status: 'IN_PROGRESS' }, actor, scope)).toEqual(['SUBMIT']);
  expect(canReadIdea({ ...task, assignedDesignerId: 'peer' }, scope)).toBe(false);
  expect(canReadIdea({ ...task, designTeamId: 'other' }, scope)).toBe(false);
});

test.each([designer, auth('worker', { scopeType: 'own', scopeId: null, permissions: ['DESIGN:WORK'] }),
  { accountId: 'worker', permissions: ['DESIGN:WORK'] }])('a designer cannot see or claim unassigned requests', async actor => {
  const scope = await resolveIdeaScope(actor);
  const open = { ...task, assignedDesignerId: null };
  expect(canReadIdea(open, scope)).toBe(false);
  expect(allowedIdeaActions(open, actor, scope)).toEqual([]);
  expect(canReadIdea({ ...open, designTeamId: 'other' }, scope)).toBe(false);
  expect(canReadIdea({ ...open, status: 'CANCELLED' }, scope)).toBe(false);
  expect(canReadIdea({ ...open, status: 'APPROVED', assignedDesignerId: 'other' }, scope)).toBe(false);
});

test('assignment-only access keeps independent review grants and requires assign to claim', async () => {
  const open = { ...task, assignedDesignerId: null };
  const worker = auth('worker', team('design', 'DESIGN:WORK', 'DESIGN:SELF_ASSIGN'));
  expect(canReadIdea(open, await resolveIdeaScope(worker))).toBe(false);
  const reviewer = { ...worker, permissions: ['DESIGN:REVIEW'] };
  const reviewScope = await resolveIdeaScope(reviewer);
  expect(canReadIdea(open, reviewScope)).toBe(true);
  expect(allowedIdeaActions(open, reviewer, reviewScope)).toEqual([]);
  const leader = auth('worker', ...worker.scopes, team('design', 'DESIGN:ASSIGN'));
  expect(allowedIdeaActions(open, leader, await resolveIdeaScope(leader))).toEqual(['ASSIGN', 'SELF_ASSIGN']);
});

test('assigned designer needs live membership and cannot see peers through bundled READ', async () => {
  const scope = await resolveIdeaScope(designer);
  expect(allowedIdeaActions({ ...task, status: 'ASSIGNED' }, designer, scope)).toEqual(['START']);
  expect(canReadIdea({ ...task, assignedDesignerId: 'other' }, scope)).toBe(false);
  organization.listAccountOrganizationSummaries.mockResolvedValue([]);
  expect(canReadIdea(task, await resolveIdeaScope(designer))).toBe(false);
});

test.each([auth('empty'), auth('seller', { scopeType: 'shop', scopeId: 'shop', permissions: ['DESIGN:READ', 'DESIGN:IDEA_REQUEST'] }),
  auth('other', { ...team('design', 'DESIGN:WRITE'), validUntil: '2020-01-01' })])('empty, shop and expired grants fail closed', async actor => {
  expect(canReadIdea(task, await resolveIdeaScope(actor))).toBe(false);
});
