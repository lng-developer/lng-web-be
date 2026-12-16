const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
jest.mock('../../src/modules/hr/public', () => ({ getEmployeeProfileByAccountId: jest.fn() }));
jest.mock('../../src/modules/order/services/orderTimeline.service', () => ({ appendTimeline: jest.fn() }));
jest.mock('../../src/modules/order/services/orderNotification.service', () => ({ notifyAssignedStaff: jest.fn() }));
jest.mock('../../src/modules/order/services/orderProductionRecheck.service', () => ({ recheckProductionForOrder: jest.fn() }));
jest.mock('../../src/modules/audit/public', () => ({ record: jest.fn() }));
const hr = require('../../src/modules/hr/public');
const Order = require('../../src/modules/order/models/order.model');
const Item = require('../../src/modules/order/models/orderItem.model');
const Case = require('../../src/modules/order/models/orderCase.model');
const service = require('../../src/modules/order/services/orderCase.service');
const submissions = require('../../src/modules/vendorSubmission/repositories/vendorSubmission.repository');
const id = () => new mongoose.Types.ObjectId();
const actor = { accountId: String(id()), permissions: ['ORDERS:READ'] };
const scope = (shopId, ...permissions) => ({ scopeType: 'shop', scopeId: String(shopId), permissions });
let db;
jest.setTimeout(120000);
beforeAll(async () => {
  db = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(db.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await db?.stop();
});

async function orderFixture(skus) {
  const shopId = id();
  const orderId = id();
  const items = skus.map(sku => ({ _id: id(), orderId, externalItemId: String(id()), shopId, sku, status: 'PROCESSING' }));
  await Order.collection.insertOne({ _id: orderId, shopId, status: 'PROCESSING', externalOrderId: String(id()) });
  await Item.collection.insertMany(items);
  const create = (item, patch) => Case.create({
    orderId, shopId, orderItemId: item?._id, title: 'Review', status: 'OPEN', source: 'MANUAL', ...patch,
  });
  return { shopId, orderId, items, create };
}

test('seller sees owned lines and shared order cases only, including counts, detail, comments and writes', async () => {
  const seller = { ...actor, roles: ['SALES'], permissions: ['ORDERS:READ', 'ORDERS:WRITE', 'ORDERS:CASE_MANAGE'] };
  hr.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'J123' });
  const { orderId, items, create } = await orderFixture(['J123-A', 'K002-B']);
  const owned = await create(items[0], { createdAt: new Date(1) });
  const shared = await create(null, { createdAt: new Date(2) });
  const foreign = await create(items[1]);
  const other = await orderFixture(['K002-C']);
  await other.create();
  const page = await service.listOrderCases({ limit: 1, page: 2 }, seller);
  expect(page.total).toBe(2);
  expect(page.items[0].id).toBe(String(owned._id));
  expect((await service.getOrderCase(String(shared._id), seller)).sku).toBeNull();
  expect((await service.listOrderCases({ orderItemId: String(items[1]._id) }, seller)).total).toBe(0);
  await expect(service.getOrderCase(String(foreign._id), seller)).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.addOrderCaseComment(String(foreign._id), { body: 'x' }, seller)).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.createOrderCase({ orderId, orderItemId: items[1]._id, title: 'x' }, seller))
    .rejects.toMatchObject({ statusCode: 403 });
  hr.getEmployeeProfileByAccountId.mockResolvedValue(null);
  expect((await service.listOrderCases({}, seller)).total).toBe(0);
});

test('case management and write must apply to the same shop while comments still need only write', async () => {
  const { orderId, shopId, create } = await orderFixture(['M001-A']);
  const caseId = String((await create())._id);
  const auth = { ...actor, scopes: [
    scope(shopId, 'ORDERS:WRITE'), scope(id(), 'ORDERS:CASE_MANAGE'),
    { ...scope(shopId, 'ORDERS:CASE_MANAGE'), validUntil: new Date(1) },
  ] };
  const detail = await service.getOrderCase(caseId, auth);
  expect(detail.allowedActions).toEqual(['COMMENT']);
  for (const operation of [
    () => service.createOrderCase({ orderId, title: 'x' }, auth),
    () => service.updateOrderCase(caseId, { blocking: false }, auth),
    () => service.resolveOrderCase(caseId, {}, auth),
    () => service.cancelOrderCase(caseId, {}, auth),
  ]) await expect(operation()).rejects.toMatchObject({ statusCode: 403 });
  await expect(service.addOrderCaseComment(caseId, { body: 'OK' }, auth)).resolves.toMatchObject({ id: caseId });
  auth.scopes.push(scope(shopId, 'ORDERS:CASE_MANAGE'));
  await expect(service.updateOrderCase(caseId, { blocking: false }, auth)).resolves.toMatchObject({ blocking: false });
  const admin = { ...actor, roles: ['SUPER_ADMIN'], permissions: [] };
  expect((await service.getOrderCase(caseId, admin)).allowedActions).toContain('EDIT');
  expect((await service.listOrderCases({ shopId }, admin)).total).toBe(1);
  const expired = { ...actor, permissions: [], scopes: [{ ...scope(shopId, 'ORDERS:READ'), validUntil: new Date(1) }] };
  expect((await service.listOrderCases({ shopId }, expired)).total).toBe(0);
});

test('a shop-scoped seller cannot read the same SKU in another shop or comment outside the write scope', async () => {
  hr.getEmployeeProfileByAccountId.mockResolvedValue({ employeeCode: 'P100' });
  const first = await orderFixture(['P100-A']);
  const second = await orderFixture(['P100-A']);
  const firstCase = await first.create(first.items[0]);
  const secondCase = await second.create(second.items[0]);
  const seller = { accountId: String(id()), roles: ['SALES'], scopes: [scope(first.shopId, 'ORDERS:WRITE')] };
  expect((await service.listOrderCases({}, seller)).items.map(row => row.id)).toEqual([String(firstCase._id)]);
  expect((await service.listOrderCases({ shopId: second.shopId }, seller)).total).toBe(0);
  await expect(service.getOrderCase(String(secondCase._id), seller)).rejects.toMatchObject({ statusCode: 403 });
  seller.scopes.push(scope(second.shopId, 'ORDERS:READ'));
  await expect(service.getOrderCase(String(secondCase._id), seller)).resolves.toMatchObject({ sku: 'P100-A' });
  await expect(service.addOrderCaseComment(String(secondCase._id), { body: 'x' }, seller))
    .rejects.toMatchObject({ statusCode: 403 });
});

test('older R10–R14 rows use the same vendor as their detail before paging, counting and age filtering', async () => {
  const { orderId, shopId, items, create } = await orderFixture(['V900-A']);
  const vendorId = id();
  const submission = await submissions.create({
    orderId, shopId, productionTaskId: id(), orderItemId: items[0]._id, status: 'SUBMITTED',
    payloadSnapshot: { vendorProduct: { vendor: { id: String(vendorId), name: 'Vendor' } } },
  });
  const evidenceAt = new Date(1500);
  const base = { source: 'SYSTEM', vendorSubmissionId: submission._id, firstDetectedAt: new Date(1), evidenceAt };
  for (const reasonCode of ['TRACKING_DELAYED', 'SHIP_BY_OVERDUE', 'TRACKING_INCOMPLETE', 'AMAZON_UPLOAD_FAILED', 'SHIPMENT_EXCEPTION']) {
    await create(items[0], { ...base, reasonCode });
  }
  await create(items[0], { ...base, vendorId: id() });
  await create(items[0], { ...base, vendorId });
  const page = await service.listOrderCases({
    shopId, vendorId: String(vendorId), minAgeHours: 1, q: 'Review', limit: 2, page: 3,
  }, actor);
  expect(page.total).toBe(6);
  expect(page.items).toHaveLength(2);
  expect(page.items[0]).toMatchObject({ vendorId: String(vendorId), evidenceAt });
  expect((await service.getOrderCase(page.items[0].id, actor)).evidenceAt).toEqual(evidenceAt);
});

test('retry and remap use only the eligible verified submission, item and shop', async () => {
  const { orderId, shopId, items, create } = await orderFixture(['V100-A']);
  const orderItemId = items[0]._id;
  const auth = { ...actor, scopes: [scope(shopId, 'MAPPING:WRITE', 'VENDOR_SUBMISSIONS:WRITE')] };
  const Submission = require('../../src/modules/vendorSubmission/models/vendorSubmission.model');
  const vendorId = id();
  const env = jest.replaceProperty(process, 'env', { ...process.env, VENDOR_SUBMISSION_PACKED_WRITE: 'true' });
  let sub;
  try {
    sub = await submissions.create({
      orderId, shopId, orderItemId, productionTaskId: id(), status: 'FAILED', provider: 'PRINTWAY',
      payloadSnapshot: { vendorProduct: { vendor: { id: String(vendorId) } }, fulfillmentOrder: { items: ['test'] } },
    });
  } finally { env.restore(); }
  expect((await submissions.findCaseSubmission(sub._id)).vendorId).toBe(String(vendorId));
  const row = await create(items[0], {
    source: 'SYSTEM', vendorSubmissionId: sub._id, vendorId, reasonCode: 'VENDOR_OUT_OF_STOCK',
  });
  const actions = async () => (await service.getOrderCase(String(row._id), auth)).allowedActions;
  expect(await actions()).toEqual(expect.arrayContaining(['RETRY_VENDOR', 'REMAP']));
  for (const patch of [
    { vendorExternalOrderId: 'accepted' }, { vendorOrderCode: 'accepted' }, { submittedAt: new Date() },
    { status: 'NEEDS_REVIEW' }, { orderItemId: id() }, { shopId: id() }, { orderId: id() },
  ]) {
    await Submission.collection.updateOne({ _id: sub._id }, { $set: patch });
    expect(await actions()).toEqual([]);
    await Submission.collection.updateOne({ _id: sub._id }, { $set: {
      vendorExternalOrderId: null, vendorOrderCode: null, submittedAt: null, orderId, orderItemId, shopId, status: 'FAILED',
    } });
  }
  for (const patch of [
    { provider: 'MERCHIZE' }, { 'payloadSnapshot.bundledSubmissionIds': [id(), id()] },
    { 'payloadSnapshot.bundledItems': [{ orderItemId }, { orderItemId: id() }] },
  ]) {
    await Submission.collection.updateOne({ _id: sub._id }, { $set: patch });
    expect(await actions()).not.toContain('RETRY_VENDOR');
    await Submission.collection.updateOne({ _id: sub._id }, { $set: { provider: 'PRINTWAY' },
      $unset: { 'payloadSnapshot.bundledItems': '', 'payloadSnapshot.bundledSubmissionIds': '' } });
  }
  const sibling = { _id: id(), orderId, shopId, externalItemId: String(id()), sku: 'V100-B', status: 'PROCESSING' };
  await Item.collection.insertOne(sibling);
  expect(await actions()).not.toContain('RETRY_VENDOR');
  await Item.updateOne({ _id: sibling._id }, { $set: { status: 'CANCELLED' } });
  expect(await actions()).toContain('RETRY_VENDOR');
  await Item.updateOne({ _id: orderItemId }, { $set: { status: 'CANCELLED' } });
  expect(await actions()).toEqual([]);
});
