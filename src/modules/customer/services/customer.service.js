const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const auth = require('../../auth/public');
const repository = require('../repositories/customer.repository');
const {
  toCustomerDto,
  toCustomerEventDto,
  toCustomerNoteDto,
  toCustomerSummaryDto,
} = require('../dtos/customer.dto');

function notFound() {
  return new AppError('Customer not found', 404, true, errorCodes.RESOURCE_NOT_FOUND);
}

const NON_SHOP_SCOPES = new Set(['own', 'team', 'department']);

function hasOrgScopedCustomerPerm(authContext = {}, permList) {
  return Boolean(authContext?.actionRbac) && (authContext.scopes || []).some(
    (scope) => NON_SHOP_SCOPES.has(String(scope.scopeType).toLowerCase())
      && (scope.permissions || []).some((p) => permList.includes(p)),
  );
}

function scopedParams(params = {}, authContext = {}) {
  const permissions = authContext.permissions || [];
  const readPerms = ['CUSTOMERS:READ', 'CUSTOMERS:WRITE', 'CUSTOMERS:MANAGE'];
  if (readPerms.some((permission) => permissions.includes(permission))) return params;
  if (hasOrgScopedCustomerPerm(authContext, readPerms)) return params;
  const shopIds = (authContext.scopes || [])
    .filter((scope) => String(scope.scopeType).toLowerCase() === 'shop')
    .filter((scope) => (scope.permissions || []).some((permission) => readPerms.includes(permission)))
    .map((scope) => String(scope.scopeId))
    .filter(Boolean);
  if (authContext.actionRbac) return { ...params, allowedShopIds: shopIds };
  return { ...params, shopIds: params.shopId ? shopIds.filter(id => id === params.shopId) : shopIds };
}

function allows(authContext, permission, shopIds) {
  if (!authContext?.actionRbac) return true;
  if (auth.canAction(authContext, permission, { scopeType: 'global' })) return true;
  if (auth.allowedScopes(authContext, permission).some(({ scopeType }) => NON_SHOP_SCOPES.has(scopeType))) {
    return true;
  }
  return Boolean(shopIds?.length) && shopIds.every(id => id
    && auth.canAction(authContext, permission, { scopeType: 'shop', scopeId: String(id) }));
}

function customerAccess(customer, authContext, permission) {
  return allows(authContext, permission, customer.shops?.map(shop => shop.shopId));
}

function queryAccess(params, authContext) {
  const query = scopedParams(params, authContext);
  const financials = allows(authContext, 'CUSTOMERS:READ_FINANCIALS', query.allowedShopIds);
  if ((!financials && (query.sort === 'revenueDesc' || params.minRevenue != null))
    || ((params.search || params.batchSearch) && !allows(authContext, 'CUSTOMERS:READ_PII', query.allowedShopIds))) {
    throw new AppError('Forbidden', 403, true, errorCodes.AUTHORIZATION_ERROR);
  }
  return { query, financials };
}

function customerDto(customer, authContext) {
  const dto = toCustomerDto(customer);
  if (!customerAccess(customer, authContext, 'CUSTOMERS:READ_PII')) {
    for (const key of ['identityKey', 'externalBuyerId', 'name', 'emailMasked', 'phoneMasked']) delete dto[key];
  }
  if (!customerAccess(customer, authContext, 'CUSTOMERS:READ_FINANCIALS')) {
    delete dto.totalRevenueAmount;
    delete dto.totalCostAmount;
    delete dto.averageOrderValue;
  }
  return dto;
}

async function authorizedCustomer(customerId, authContext, permission) {
  const customer = await repository.findById(customerId);
  if (!customer || !customerAccess(customer, authContext, permission)) throw notFound();
  return customer;
}

async function listCustomers(params, authContext) {
  const { query } = queryAccess(params, authContext);
  const result = await repository.listCustomers(query);
  return { ...result, items: result.items.map(item => customerDto(item, authContext)) };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(rows) {
  return `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

async function exportCustomersCsv(params, authContext) {
  const result = await listCustomers({ ...params, page: 1, limit: params.limit || 5000 }, authContext);
  return csvRows([
    [
      'Customer ID', 'Name', 'Email', 'Phone', 'Lifecycle', 'Care status', 'Orders',
      'Order items', 'Revenue (minor)', 'AOV (minor)', 'Currency', 'Countries',
      'Shops', 'First order at', 'Last order at', 'Last order age days',
    ],
    ...result.items.map((customer) => [
      customer.id,
      customer.name,
      customer.emailMasked,
      customer.phoneMasked,
      customer.lifecycle,
      customer.careStatus,
      customer.orderCount,
      customer.orderItemCount,
      customer.totalRevenueAmount,
      customer.averageOrderValue,
      customer.currency,
      (customer.countries || []).join('|'),
      (customer.shops || []).map((shop) => shop.name || shop.shopId).filter(Boolean).join('|'),
      customer.firstOrderAt,
      customer.lastOrderAt,
      customer.lastOrderAgeDays,
    ]),
  ]);
}

async function getSummary(params, authContext) {
  const { query, financials } = queryAccess(params, authContext);
  const summary = toCustomerSummaryDto(await repository.summarize(query));
  if (!financials) {
    delete summary.totalRevenueAmount;
    delete summary.averageOrderValue;
  }
  return summary;
}

async function getCustomerById(customerId, authContext) {
  const customer = await authorizedCustomer(customerId, authContext, 'CUSTOMERS:READ_DETAIL');
  const dto = customerDto(customer, authContext);
  if (!customerAccess(customer, authContext, 'CUSTOMERS:READ_TIMELINE')) return dto;
  const [events, notes] = await Promise.all([
    repository.listEvents(customerId, { page: 1, limit: 10 }),
    repository.listNotes(customerId, { limit: 10 }),
  ]);
  return {
    ...dto,
    latestEvents: events.items.map(toCustomerEventDto),
    latestNotes: notes.map(toCustomerNoteDto),
  };
}

async function listTimeline(customerId, params, authContext) {
  await authorizedCustomer(customerId, authContext, 'CUSTOMERS:READ_TIMELINE');
  const [events, notes] = await Promise.all([
    repository.listEvents(customerId, params),
    repository.listNotes(customerId, { limit: params.limit }),
  ]);
  return {
    events: events.items.map(toCustomerEventDto),
    notes: notes.map(toCustomerNoteDto),
  };
}

async function addNote(customerId, payload, authContext = {}) {
  const customer = await authorizedCustomer(customerId, authContext, 'CUSTOMERS:ADD_NOTE');
  if (payload.careStatus && !customerAccess(customer, authContext, 'CUSTOMERS:UPDATE_CARE_STATUS')) throw notFound();
  const note = await repository.createNote({
    customerId,
    body: payload.body,
    type: payload.type || 'GENERAL',
    createdBy: authContext.accountId || null,
  });
  const saved = await repository.saveCustomer({
    ...customer,
    careStatus: payload.careStatus || customer.careStatus,
    lastCareNoteAt: new Date(),
  });
  await repository.createEvent({
    customerId,
    eventType: 'NOTE_ADDED',
    sourceModule: 'customer',
    sourceId: String(note._id),
    message: payload.body,
    occurredAt: note.createdAt,
    metadata: { type: note.type },
  });
  return { customer: customerDto(saved, authContext), note: toCustomerNoteDto(note) };
}

async function updateCareStatus(customerId, payload, authContext = {}) {
  const customer = await authorizedCustomer(customerId, authContext, 'CUSTOMERS:UPDATE_CARE_STATUS');
  if (payload.note && !customerAccess(customer, authContext, 'CUSTOMERS:ADD_NOTE')) throw notFound();
  const saved = await repository.saveCustomer({
    ...customer,
    careStatus: payload.careStatus,
    lastCareNoteAt: payload.note ? new Date() : customer.lastCareNoteAt,
  });
  if (payload.note) {
    await addNote(customerId, { body: payload.note, type: 'CARE' }, authContext);
  } else {
    await repository.createEvent({
      customerId,
      eventType: 'CARE_STATUS_CHANGED',
      sourceModule: 'customer',
      sourceId: customerId,
      message: `Care status changed to ${payload.careStatus}`,
      occurredAt: new Date(),
      metadata: { careStatus: payload.careStatus },
    });
  }
  return customerDto(saved, authContext);
}

module.exports = {
  addNote,
  exportCustomersCsv,
  getCustomerById,
  getSummary,
  listCustomers,
  listTimeline,
  updateCareStatus,
};
