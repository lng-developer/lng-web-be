const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const ProductionTask = require('../../../src/modules/production/models/productionTask.model');
const repository = require('../../../src/modules/production/repositories/productionTask.repository');
const { toProductionTaskDto } = require('../../../src/modules/production/dtos/productionTask.dto');

const flag = 'PRODUCTION_TASK_CUSTOMIZATION_PACKED_WRITE';
const inputsPath = 'customizationSnapshot.customerInputs';
const id = () => new mongoose.Types.ObjectId();
let server;

jest.setTimeout(60000);

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri('lng_web_be_develop'));
  await ProductionTask.init();
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env[flag];
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

test('compresses customization details without changing the asset queries or concurrent slot edits', async () => {
  const image = String(id());
  const legacyImage = String(id());
  const psd = id();
  const worker = id();
  const firstSlot = id();
  const secondSlot = id();
  const orderItemId = id();
  const listingId = String(id());
  const customizationSnapshot = {
    customerInputs: {
      texts: [{ label: 'Personalized name', value: 'Taylor' }],
      options: Array.from({ length: 12 }, (_, i) => ({
        label: 'Select colors for the requested personalization', value: 'Cranberry red', index: i,
      })),
      images: [{ assetId: image, placement: 'front' }],
    },
    imageAssets: [{ assetId: legacyImage }],
  };
  const task = await repository.upsertByOrderItem(orderItemId, {
    orderItemId, orderId: id(), shopId: id(), fulfillmentPlanId: id(), status: 'NEED_SCALE',
    assignedDesignUserId: worker,
    orderItemSnapshot: { sku: 'TEST-SKU' },
    listingSnapshot: { id: listingId, psdTemplateAssetId: String(psd) },
    customizationSnapshot,
    fileChecks: [
      { _id: firstSlot, slotKey: 'FRONT', sourceType: 'CUSTOMER_IMAGE' },
      { _id: secondSlot, slotKey: 'PSD', sourceType: 'PSD_TEMPLATE', inputAssetId: psd },
    ],
  });
  const raw = () => ProductionTask.collection.findOne({ _id: task._id });
  const stats = () => mongoose.connection.db.command({ collStats: ProductionTask.collection.name });
  const initialSize = (await stats()).size;
  const initial = await raw();
  const queries = async () => ({
    task: toProductionTaskDto(await repository.findById(task._id)),
    list: await repository.list({ search: 'TEST-SKU' }),
    urgency: await repository.list({ sort: 'urgency' }),
    summary: await repository.summarize({ search: 'TEST-SKU' }),
    queue: await repository.summarizeQueueCounts({}),
    export: await repository.listForExport({ sort: 'urgency' }),
    assets: await Promise.all([
      repository.findAssignedTaskReferencingInputAsset(image, worker),
      repository.findAssignedTaskReferencingInputAsset(String(psd), worker),
      repository.findSellerTaskReferencingAsset(legacyImage, [orderItemId]),
    ]),
  });
  const before = await queries();
  expect(before.assets).toEqual(Array(3).fill({ _id: task._id }));
  await expect(repository.rewriteCustomizationInputs({ mode: 'pack' })).resolves.toMatchObject({ eligible: 1, written: 0 });
  expect(await raw()).toEqual(initial);

  const collectionUpdate = ProductionTask.collection.updateOne.bind(ProductionTask.collection);
  jest.spyOn(ProductionTask.collection, 'updateOne').mockImplementationOnce(async (filter, update) => {
    await collectionUpdate({ _id: task._id }, { $set: { [`${inputsPath}.images.0.placement`]: 'back' } });
    return collectionUpdate(filter, update);
  });
  await expect(repository.rewriteCustomizationInputs({ mode: 'pack', dryRun: false }))
    .resolves.toMatchObject({ written: 0, conflicts: 1 });
  expect((await raw()).customizationSnapshot.customerInputs.images[0].placement).toBe('back');
  await collectionUpdate({ _id: task._id }, { $set: { [`${inputsPath}.images.0.placement`]: 'front' } });

  await expect(repository.rewriteCustomizationInputs({ mode: 'pack', dryRun: false }))
    .resolves.toMatchObject({ written: 1, conflicts: 0 });
  const packed = await raw();
  expect(packed.customizationSnapshot.customerInputs).toEqual({
    images: customizationSnapshot.customerInputs.images,
    _packedBson: expect.anything(),
  });
  expect(packed.fileChecks).toEqual(initial.fileChecks);
  expect(packed.updatedAt).toEqual(initial.updatedAt);
  expect(await queries()).toEqual(before);
  expect((await stats()).size).toBeLessThan(initialSize);
  await expect(repository.rewriteCustomizationInputs({ mode: 'pack', dryRun: false }))
    .resolves.toMatchObject({ written: 0 });
  await expect(repository.rewriteCustomizationInputs({ mode: 'inline', dryRun: false }))
    .resolves.toMatchObject({ written: 1 });
  expect(await raw()).toEqual(initial);
  expect((await stats()).size).toBe(initialSize);

  process.env[flag] = 'true';
  const rewritten = await repository.updateById(task._id, { customizationSnapshot });
  expect(rewritten.customizationSnapshot).toEqual(task.customizationSnapshot);
  expect((await raw()).customizationSnapshot.customerInputs._packedBson).toBeDefined();
  const outputAssetId = id();
  await Promise.all([
    repository.updateFileCheckOutputIfMutable(task._id, firstSlot, { outputAssetId: null },
      { outputAssetId, scaleStatus: 'SCALED' }),
    repository.removeFileCheckIfMutable(task._id, secondSlot),
  ]);
  const final = await repository.findByOrderItem(orderItemId);
  expect(final.customizationSnapshot).toEqual(task.customizationSnapshot);
  expect(final.fileChecks).toMatchObject([{ _id: firstSlot, outputAssetId, scaleStatus: 'SCALED' }]);
  expect(await repository.findSellerTaskReferencingAsset(outputAssetId, [orderItemId])).toEqual({ _id: task._id });

  delete process.env[flag];
  await repository.updateById(task._id, { customizationSnapshot });
  expect((await raw()).customizationSnapshot.customerInputs).toEqual(customizationSnapshot.customerInputs);
});
