const { assertValidObjectId } = require('../../../shared/utils/objectId');
const productTypeGroupRepository = require('../repositories/productTypeGroup.repository');
const { recordStatuses } = require('../constants/catalog.constants');
const { toProductTypeGroupDto, toPaginatedResponse } = require('../dtos/catalog.dto');
const { conflict, mapDuplicate, notFound } = require('./catalogError.helpers');
const { catalog, invalidateCatalog } = require('./catalogCache');

async function assertProductTypeGroupActive(productTypeGroupId) {
  assertValidObjectId(productTypeGroupId, 'productTypeGroupId');
  const group = await productTypeGroupRepository.findById(productTypeGroupId);
  if (!group) throw notFound('Product type group not found');
  if (group.status !== recordStatuses.ACTIVE) throw conflict('Product type group is not active');
  return group;
}

async function listProductTypeGroups(query = {}) {
  return catalog.read(['groups', query], async () => (
    toPaginatedResponse(await productTypeGroupRepository.list(query), toProductTypeGroupDto)
  ));
}

async function listActiveProductTypeGroupOptions() {
  const groups = await productTypeGroupRepository.listActiveForOptions();
  return groups.map(({ _id, code, name }) => ({ id: String(_id), code, name }));
}

async function createProductTypeGroup(payload) {
  try {
    const group = await productTypeGroupRepository.create(payload);
    await invalidateCatalog();
    return toProductTypeGroupDto(group);
  } catch (error) {
    await mapDuplicate(error, 'Product type group code already exists');
  }
}

async function updateProductTypeGroup(groupId, patch) {
  assertValidObjectId(groupId, 'productTypeGroupId');
  try {
    const group = await productTypeGroupRepository.update(groupId, patch);
    if (!group) throw notFound('Product type group not found');
    await invalidateCatalog();
    return toProductTypeGroupDto(group);
  } catch (error) {
    await mapDuplicate(error, 'Product type group code already exists');
  }
}

async function getProductTypeGroupById(groupId) {
  assertValidObjectId(groupId, 'productTypeGroupId');
  const group = await productTypeGroupRepository.findById(groupId);
  if (!group) throw notFound('Product type group not found');
  return group;
}

async function findProductTypeGroupByCode(code) {
  const normalizedCode = code === undefined || code === null ? '' : String(code).trim().toUpperCase();
  if (!normalizedCode) return null;
  return productTypeGroupRepository.findByCode(normalizedCode);
}

module.exports = {
  assertProductTypeGroupActive,
  listProductTypeGroups,
  listActiveProductTypeGroupOptions,
  createProductTypeGroup,
  updateProductTypeGroup,
  getProductTypeGroupById,
  findProductTypeGroupByCode,
};
