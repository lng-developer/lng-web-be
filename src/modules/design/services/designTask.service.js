const AppError = require('../../../shared/errors/appError');
const errorCodes = require('../../../shared/constants/errorCodes');
const httpStatus = require('../../../shared/constants/httpStatus');
const { assertValidObjectId } = require('../../../shared/utils/objectId');
const { normalizePagination } = require('../../../shared/utils/pagination');
const { MAX_REPORT_ROWS, assertReportSize, reportCsv } = require('../../../shared/utils/reportCsv');
const authPublic = require('../../auth/public');
const hrPublic = require('../../hr/public');
const organizationPublic = require('../../organization/public');
const catalogPublic = require('../../catalog/public');
const mediaPublic = require('../../media/public');
const mappingPublic = require('../../mapping/public');
const productionPublic = require('../../production/public');
const shopPublic = require('../../shop/public');
const workScorePublic = require('../../workScore/public');
const logger = require('../../../shared/utils/logger');
const {
  activeDesignTaskStatuses,
  designPermissions,
  designTaskOutputTypes,
  designTaskPriorities,
  designTaskSubmissionStatuses,
  designTaskStatuses,
  designTaskTypes,
} = require('../constants/design.constants');
const scoreRepository = require('../repositories/designSubmissionScore.repository');
const repository = require('../repositories/designTask.repository');
const idea = require('./ideaTask.service');
const { allowedActions } = require('./designWorkflow');
const { designScoreInput } = require('./designWorkScore.service');
const { recordDesignOperation } = require('./designOperationAudit.service');
const designNotificationService = require('./designNotification.service');
const { toDesignTaskDto, toId, toPaginatedResponse, toAsinSummaryDto } = require('../dtos/designTask.dto');
const {
  toPsdFileListItemDto,
  toSubmissionScoreListItemDto,
} = require('../dtos/designWorkspace.dto');

const SHOP_SCOPE_TYPE = 'shop';
const TEAM_SCOPE_TYPE = 'team';
const PSD_MISSING_STATUS = 'MISSING';
const DESIGN_READ_SCOPE_PERMISSIONS = [
  designPermissions.READ,
  designPermissions.ASSIGN,
  designPermissions.CANCEL,
  designPermissions.WRITE,
  designPermissions.REVIEW,
];

function appError(message, statusCode, code, details) {
  return new AppError(message, statusCode, true, code, details);
}

function notFound(message) {
  return appError(message, httpStatus.NOT_FOUND, errorCodes.RESOURCE_NOT_FOUND);
}

function conflict(message, details) {
  return appError(message, httpStatus.CONFLICT, errorCodes.CONFLICT_ERROR, details);
}

function validationError(message, details) {
  return appError(message, httpStatus.BAD_REQUEST, errorCodes.VALIDATION_ERROR, details);
}

function forbidden() {
  return appError('Forbidden', httpStatus.FORBIDDEN, errorCodes.AUTHORIZATION_ERROR);
}

function hasPermission(authContext = {}, permission) {
  const permissions = [
    ...(authContext.permissions || []),
    ...(authContext.scopes || []).flatMap((scope) => scope.permissions || []),
  ];
  return permissions.includes(permission) || permissions.includes(designPermissions.WRITE) || (
    permission === designPermissions.READ
    && permissions.includes(designPermissions.WRITE)
  );
}

function hasGlobalPermission(authContext = {}, permission) {
  const permissions = authContext.permissions || [];
  return permissions.includes(permission) || permissions.includes(designPermissions.WRITE);
}

function hasGlobalAnyPermission(authContext = {}, permissions = []) {
  return permissions.some((permission) => hasGlobalPermission(authContext, permission));
}

function hasExplicitPermission(authContext = {}, permission) {
  return [
    ...(authContext.permissions || []),
    ...(authContext.scopes || []).flatMap((scope) => scope.permissions || []),
  ].includes(permission);
}

function hasTeamScopedPermission(authContext = {}, permission) {
  return (authContext.scopes || []).some((scope) => (
    scope.scopeType === TEAM_SCOPE_TYPE
    && (scope.permissions || []).includes(permission)
  ));
}

function hasTeamQueueScope(authContext = {}) {
  return authPublic.hasTeamQueueScope(authContext, {
    permissions: [designPermissions.REVIEW, designPermissions.WRITE, designPermissions.ASSIGN, designPermissions.CANCEL],
  });
}

function isSystemContext(authContext = {}) {
  return authContext && authContext.system === true;
}

function scopedShopIds(authContext = {}, permissions = []) {
  return [...new Set((authContext.scopes || [])
    .filter((scope) => scope.scopeType === SHOP_SCOPE_TYPE)
    .filter((scope) => permissions.some((permission) => (scope.permissions || []).includes(permission)))
    .map((scope) => String(scope.scopeId))
    .filter(Boolean))];
}

function normalizeQueryAliases(query = {}) {
  const normalized = { ...query };
  if (normalized.sellerId && !normalized.shopId) normalized.shopId = normalized.sellerId;
  delete normalized.sellerId;
  return normalized;
}

function assertCanAccessShop(shopId, permission, authContext = {}) {
  if (isSystemContext(authContext)) return;
  if (hasGlobalPermission(authContext, permission)) return;
  if (!authContext.actionRbac && hasTeamScopedPermission(authContext, permission)) return;
  if (!authPublic.canAccessScope(authContext, permission, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId })) {
    throw forbidden();
  }
}

function assertCanAccessShopAny(shopId, permissions, authContext = {}) {
  if (isSystemContext(authContext)) return;
  if (permissions.some((permission) => hasGlobalPermission(authContext, permission))) return;
  if (!authContext.actionRbac && permissions.some((permission) => hasTeamScopedPermission(authContext, permission))) return;
  if (permissions.some((permission) => (
    authPublic.canAccessScope(authContext, permission, { scopeType: SHOP_SCOPE_TYPE, scopeId: shopId })
  ))) return;
  throw forbidden();
}

function isAssignedToActor(task, authContext = {}) {
  return authContext.accountId
    && task.assignedDesignerId
    && String(task.assignedDesignerId) === String(authContext.accountId);
}

function hasFullRead(authContext = {}) {
  return DESIGN_READ_SCOPE_PERMISSIONS.some(permission => hasPermission(authContext, permission));
}

function hasPsdRequesterPermission(authContext = {}) {
  return hasExplicitPermission(authContext, designPermissions.PSD_REQUEST);
}

async function getPsdRequesterAccountIds(authContext = {}) {
  if (!authContext.accountId || !hasPsdRequesterPermission(authContext)) return [];
  if (authPublic.personalSellerAccountId?.(authContext)) return [String(authContext.accountId)];
  if (!hasTeamScopedPermission(authContext, designPermissions.PSD_REQUEST)) {
    return [String(authContext.accountId)];
  }
  return uniqueIds([
    authContext.accountId,
    ...(await authPublic.listTeamScopedAccountIds(authContext, [designPermissions.PSD_REQUEST])),
  ]);
}

async function assertCanAccessPsdRequesterTask(task, authContext = {}) {
  if (isSystemContext(authContext) && !authContext.accountId) return;
  if (task.taskType !== designTaskTypes.PSD_TEMPLATE || !task.requestedByAccountId) throw forbidden();
  const requesterAccountIds = await getPsdRequesterAccountIds(authContext);
  if (!requesterAccountIds.includes(String(task.requestedByAccountId))) throw forbidden();
}

async function assertActionTask(task, auth, targetDesignerId) {
  if (!auth?.actionRbac || auth.system) return;
  const codes = auth.actionPolicy.split('+');
  if (codes.every(code => authPublic.canAction(auth, code, { scopeType: 'shop', scopeId: task.shopId }))) return;
  if (auth.scopes.some(s => s.scopeType === 'own') && isAssignedToActor(task, auth)
    && (!targetDesignerId || String(targetDesignerId) === String(auth.accountId))) return;
  const members = await authPublic.listTeamScopedAccountIds(auth, codes);
  const assignedId = toId(task.assignedDesignerId);
  if (!members.length || (assignedId && !members.includes(assignedId))
    || (targetDesignerId && !members.includes(String(targetDesignerId)))) throw forbidden();
}

async function assertCanReadTask(task, authContext = {}, scopedQuery = {}, actionsFor) {
  if (authPublic.personalSellerAccountId?.(authContext)) {
    const scope = await sellerPsdScope(authContext);
    if (task.taskType !== designTaskTypes.PSD_TEMPLATE || !scope
      || (String(task.requestedByAccountId) !== scope.sellerRequestedByAccountId
        && !scope.sellerListingIds.map(String).includes(String(task.listingId)))) throw forbidden();
    return;
  }
  if (authContext.actionRbac) return assertActionTask(task, authContext);
  if (!task.assignedDesignerId && canClaim(authContext)
    && (actionsFor ?? await taskActionsFor(authContext))(task).includes('SELF_ASSIGN')) return;
  if (hasFullRead(authContext)) {
    if (task.assignedDesignerId && hasTeamQueueScope(authContext)
      && !hasGlobalAnyPermission(authContext, DESIGN_READ_SCOPE_PERMISSIONS)
      && !DESIGN_READ_SCOPE_PERMISSIONS.some(permission => authPublic.canAccessScope(authContext, permission, { scopeType: 'shop', scopeId: task.shopId }))) {
      const members = scopedQuery.assignedDesignerIds ?? await authPublic.listTeamScopedAccountIds(authContext, DESIGN_READ_SCOPE_PERMISSIONS);
      if (!members.includes(String(task.assignedDesignerId))) throw forbidden();
    }
    assertCanAccessShopAny(task.shopId, DESIGN_READ_SCOPE_PERMISSIONS, authContext);
    return;
  }
  if (!hasTeamQueueScope(authContext) && hasExplicitPermission(authContext, designPermissions.WORK)) {
    if (isAssignedToActor(task, authContext)) return;
    throw forbidden();
  }
  if (hasPermission(authContext, designPermissions.WORK) && isAssignedToActor(task, authContext)) {
    return;
  }
  await assertCanAccessPsdRequesterTask(task, authContext);
}

function canClaim(auth) {
  return hasExplicitPermission(auth, designPermissions.SELF_ASSIGN)
    && hasExplicitPermission(auth, designPermissions.WORK);
}

async function taskActionsFor(auth = {}) {
  if (auth?.actionRbac) {
    const isPersonalSeller = Boolean(authPublic.personalSellerAccountId?.(auth));
    const can = (task, code) => authPublic.canAction(auth, code, { scopeType: SHOP_SCOPE_TYPE, scopeId: toId(task.shopId) });
    return (task) => {
      if (!auth.accountId || !activeDesignTaskStatuses.includes(task.status)) return [];
      const actions = [];
      const assigned = String(task.assignedDesignerId) === String(auth.accountId);
      const beforeStart = !task.startedAt
        && [designTaskStatuses.REQUESTED, designTaskStatuses.OPEN, designTaskStatuses.ASSIGNED].includes(task.status);
      if (beforeStart && can(task, 'DESIGN:ASSIGN')) actions.push('ASSIGN');
      if (assigned && task.status === designTaskStatuses.ASSIGNED && can(task, 'DESIGN:START')) actions.push('START');
      if (assigned
        && [designTaskStatuses.IN_PROGRESS, designTaskStatuses.REJECTED].includes(task.status)
        && can(task, 'DESIGN:SUBMIT')) {
        actions.push('SUBMIT');
      }
      if (task.status === designTaskStatuses.SUBMITTED && !isPersonalSeller) {
        if (can(task, 'DESIGN:APPROVE')) actions.push('APPROVE');
        if (can(task, 'DESIGN:REJECT')) actions.push('REJECT');
      }
      if (can(task, 'DESIGN:CANCEL')) actions.push('CANCEL');
      return actions;
    };
  }
  const teams = new Map();
  const { ASSIGN, REVIEW, CANCEL, WORK, SELF_ASSIGN } = designPermissions;
  await Promise.all([ASSIGN, REVIEW, CANCEL, WORK, SELF_ASSIGN].map(async permission => {
    if (hasTeamScopedPermission(auth, permission)) {
      teams.set(permission, new Set(await authPublic.listTeamScopedAccountIds(auth, [permission])));
    }
  }));
  return (task) => {
    const has = (permission, accountId = task.assignedDesignerId) => {
      if (authPublic.canAccessScope(auth, permission, { scopeType: 'shop', scopeId: task.shopId })) return true;
      const members = teams.get(permission);
      return Boolean(members && (accountId ? members.has(String(accountId)) : members.size));
    };
    return allowedActions(task, {
      actorId: auth.accountId,
      assign: has(ASSIGN),
      selfAssign: has(SELF_ASSIGN, auth.accountId),
      work: has(WORK, auth.accountId) || authPublic.canAccessScope(auth, WORK, { scopeType: 'own', scopeId: auth.accountId }),
      review: has(REVIEW),
      cancel: has(CANCEL),
    });
  };
}

async function requireAction(task, auth, action, targetDesignerId) {
  if (auth?.system && action === 'CANCEL') return;
  if (auth?.actionRbac) {
    if (['APPROVE', 'REJECT'].includes(action) && authPublic.personalSellerAccountId?.(auth)) throw forbidden();
    return assertActionTask(task, auth, targetDesignerId);
  }
  if (authPublic.personalSellerAccountId?.(auth)) await assertCanReadTask(task, auth);
  if (!(await taskActionsFor(auth))(task).includes(action)) throw forbidden();
}

async function transitionTask(task, patch) {
  const updated = await repository.updateById(toId(task), patch, {
    ...(task.status === designTaskStatuses.SUBMITTED && {
      $or: [{ reviewLockUntil: null }, { reviewLockUntil: { $lte: new Date() } }],
    }),
    status: task.status, assignedDesignerId: task.assignedDesignerId || null,
    ...(task.updatedAt && { updatedAt: task.updatedAt }),
  });
  if (!updated) throw conflict('Task changed. Refresh before trying again.');
  return updated;
}

function assertCanCreatePsdTask(listing, payload = {}, authContext = {}) {
  if (hasPsdRequesterPermission(authContext)) {
    if (!authContext.accountId || String(payload.requestedByAccountId) !== String(authContext.accountId)) {
      throw forbidden();
    }
    return;
  }
  assertCanAccessShop(listing.shopId, designPermissions.WRITE, authContext);
}

async function sellerPsdScope(authContext) {
  const accountId = authPublic.personalSellerAccountId?.(authContext);
  if (!accountId) return null;
  if (!hasExplicitPermission(authContext, designPermissions.READ) && !hasPsdRequesterPermission(authContext)) throw forbidden();
  const profile = await hrPublic.getEmployeeProfileByAccountId(accountId);
  const code = String(profile?.employeeCode || '').trim().toUpperCase();
  return { sellerRequestedByAccountId: accountId,
    sellerListingIds: code ? await catalogPublic.findListingIdsBySellerCode(code) : [] };
}

async function applyReadAccessFilter(query = {}, authContext = {}, { fileReport = false } = {}) {
  const normalizedQuery = normalizeQueryAliases(query);
  const sellerScope = await sellerPsdScope(authContext);
  if (!fileReport && query.taskType === designTaskTypes.IDEA && (sellerScope
    || (!hasFullRead(authContext) && hasPsdRequesterPermission(authContext)))) throw forbidden();
  if (sellerScope) return { ...normalizedQuery, ...sellerScope, taskType: designTaskTypes.PSD_TEMPLATE };
  if (authContext.actionRbac && !hasGlobalAnyPermission(authContext, DESIGN_READ_SCOPE_PERMISSIONS)) {
    const shopIds = scopedShopIds(authContext, DESIGN_READ_SCOPE_PERMISSIONS);
    if (shopIds.length) return { ...normalizedQuery, shopIds: normalizedQuery.shopId
      ? shopIds.filter(id => id === String(normalizedQuery.shopId)) : shopIds };
    const { teamMemberIds, memberIds, employeeCodes } = await authPublic.resolveScopedMembers(
      authContext,
      DESIGN_READ_SCOPE_PERMISSIONS,
    );
    return {
      ...normalizedQuery,
      scopedMemberIds: memberIds,
      scopedSellerCodes: employeeCodes,
      ...(teamMemberIds.length && !normalizedQuery.assignedDesignerId ? { includeUnassignedDesigner: true } : {}),
    };
  }
  if (!fileReport && canClaim(authContext) && !hasTeamQueueScope(authContext)
    && !hasGlobalAnyPermission(authContext, DESIGN_READ_SCOPE_PERMISSIONS)
    && (hasGlobalAnyPermission(authContext, [designPermissions.WORK])
      || hasTeamScopedPermission(authContext, designPermissions.WORK)
      || authPublic.canAccessScope(authContext, designPermissions.WORK, { scopeType: 'own', scopeId: authContext.accountId }))
    && !normalizedQuery.assignedDesignerId && (hasTeamScopedPermission(authContext, designPermissions.SELF_ASSIGN)
      || (authContext.permissions || []).includes(designPermissions.SELF_ASSIGN))) {
    return { ...normalizedQuery, claimableBy: authContext.accountId };
  }
  if (hasFullRead(authContext)) {
    if (normalizedQuery.shopId) {
      assertCanAccessShopAny(normalizedQuery.shopId, DESIGN_READ_SCOPE_PERMISSIONS, authContext);
    }
    if (hasTeamQueueScope(authContext)) {
      const teamMemberAccountIds = await authPublic.listTeamScopedAccountIds(authContext, DESIGN_READ_SCOPE_PERMISSIONS);
      const requestedDesignerId = normalizedQuery.assignedDesignerId;
      if (requestedDesignerId && !teamMemberAccountIds.includes(String(requestedDesignerId))) {
        return { ...normalizedQuery, assignedDesignerIds: [] };
      }
      return {
        ...normalizedQuery,
        assignedDesignerIds: requestedDesignerId ? uniqueIds([requestedDesignerId]) : teamMemberAccountIds,
        includeUnassignedDesigner: !requestedDesignerId,
      };
    }
    if (hasTeamScopedPermission(authContext, designPermissions.WORK) && authContext.accountId) {
      return {
        ...normalizedQuery,
        assignedDesignerId: authContext.accountId,
      };
    }
    if (!hasGlobalAnyPermission(authContext, DESIGN_READ_SCOPE_PERMISSIONS) && !normalizedQuery.shopId) {
      return {
        ...normalizedQuery,
        shopIds: scopedShopIds(authContext, DESIGN_READ_SCOPE_PERMISSIONS),
      };
    }
    return normalizedQuery;
  }

  if (hasPsdRequesterPermission(authContext)) {
    return {
      ...normalizedQuery,
      taskType: designTaskTypes.PSD_TEMPLATE,
      requestedByAccountIds: await getPsdRequesterAccountIds(authContext),
    };
  }

  if (!hasPermission(authContext, designPermissions.WORK) || !authContext.accountId) throw forbidden();
  if (normalizedQuery.shopId) assertCanAccessShop(normalizedQuery.shopId, designPermissions.WORK, authContext);
  return {
    ...normalizedQuery,
    assignedDesignerId: authContext.accountId,
  };
}

async function applyOrderIdFilter(query = {}) {
  if (!query.orderId) return query;
  const blockedTasks = await productionPublic.listPsdBlockedTasksByExternalOrderId(query.orderId);
  return {
    ...query,
    listingIds: uniqueIds((blockedTasks || []).map((task) => task.listingId)),
  };
}

function isDuplicateKey(error) {
  return error && error.code === 11000;
}

function pickId(value) {
  return toId(value);
}

function uniqueIds(values = []) {
  return [...new Set((values || []).filter(Boolean).map(String))];
}

async function designTeamIds() {
  if (typeof organizationPublic.listDesignTeams !== 'function') return [];
  return uniqueIds((await organizationPublic.listDesignTeams()).map((team) => toId(team)));
}

async function assertAssignableDesigner(assignedDesignerId) {
  const profiles = await hrPublic.listAssignableProfiles({
    accountIds: [assignedDesignerId],
    limit: 1,
    teamIds: await designTeamIds(),
  });
  if (!profiles.length) {
    throw validationError('Assigned designer is not eligible for design tasks');
  }
}

function assertTaskPayload(payload = {}) {
  if ((payload.expectedOutputs || []).includes(designTaskOutputTypes.PSD_TEMPLATE)) {
    throw validationError('PSD output must be requested from a Listing variant');
  }
  if (payload.taskType === designTaskTypes.IDEA && !String(payload.brief || '').trim()) {
    throw validationError('brief is required for IDEA task');
  }
  if (
    payload.taskType === designTaskTypes.CLONE
    && !payload.sourceListingId
    && !payload.sourceInternalTemplateId
  ) {
    throw validationError('sourceListingId or sourceInternalTemplateId is required for CLONE task');
  }
  if (
    payload.targetListingId
    && payload.listingId
    && String(payload.targetListingId) !== String(payload.listingId)
  ) {
    throw validationError('targetListingId must match listingId in V1');
  }
}

function expectedOutputsForTask(payload = {}) {
  const outputs = new Set(payload.expectedOutputs || []);
  if ([designTaskTypes.MOCKUP, designTaskTypes.PNG_ASSET, designTaskTypes.PSD_TEMPLATE].includes(payload.taskType)) {
    outputs.add(payload.taskType);
  }
  return [...outputs];
}

async function validateDesignAssets(mediaAssetIds, shopId, auth, check) {
  const ids = uniqueIds(mediaAssetIds || []);
  await Promise.all(ids.map(async (assetId) => {
    const asset = await check(assetId);
    if (auth?.actionRbac) await mediaPublic.assertAttachableAsset(asset, shopId, auth);
  }));
  return ids;
}

async function assertMediaAssetsReady(mediaAssetIds = []) {
  const ids = uniqueIds(mediaAssetIds);
  await Promise.all(ids.map((mediaAssetId) => mediaPublic.assertMediaAssetReady(mediaAssetId)));
  return ids;
}

function isPsdLikeAsset(asset) {
  const filename = String(asset?.originalFilename || '').toLowerCase();
  const mimeType = String(asset?.mimeType || '').toLowerCase();
  return filename.endsWith('.psd')
    || filename.endsWith('.zip')
    || filename.endsWith('.rar')
    || mimeType.includes('photoshop')
    || mimeType.includes('x-photoshop')
    || mimeType.includes('zip')
    || mimeType.includes('rar');
}

async function validateOutputs(task, ids, outputs) {
  const required = expectedOutputsForTask(task).map(type => ({
    PSD_TEMPLATE: 'PSD', PNG_ASSET: 'PNG', MOCKUP: 'MOCKUP',
  })[type]).filter(Boolean);
  const assets = await Promise.all(ids.map(id => mediaPublic.assertMediaAssetReady(id)));
  const byId = new Map((outputs || []).map(file => [String(file.assetId), file.kind]));
  if (outputs && (outputs.length !== ids.length || byId.size !== ids.length || ids.some(id => !byId.has(String(id))))) {
    throw validationError('Each submitted file must have exactly one output type');
  }
  const files = assets.map((asset, index) => {
    const assetId = ids[index];
    const png = /[.]png$/i.test(asset.originalFilename || '') || asset.mimeType === 'image/png';
    const image = png || /[.](jpe?g|webp)$/i.test(asset.originalFilename || '') || /^image\//.test(asset.mimeType || '');
    const kind = byId.get(String(assetId)) || (isPsdLikeAsset(asset) ? 'PSD'
      : png && (!required.includes('MOCKUP') || required.includes('PNG')) ? 'PNG' : 'MOCKUP');
    if ((kind === 'PSD' && !isPsdLikeAsset(asset)) || (kind === 'PNG' && !png)
      || (kind === 'MOCKUP' && (!image || isPsdLikeAsset(asset)))) throw validationError('Invalid output file type');
    return { assetId, kind };
  });
  if (required.some(kind => !files.some(file => file.kind === kind))
    || (required.length && files.some(file => !required.includes(file.kind)))) {
    throw validationError('Provide all requested output types');
  }
  return files;
}

function listingSnapshot(listing) {
  return {
    id: pickId(listing._id || listing.id),
    shopId: pickId(listing.shopId),
    sku: listing.sku || null,
    title: listing.title || null,
    salesChannelCode: listing.salesChannelCode || null,
    asin: listing.asin || null,
    etsyListingId: listing.etsyListingId || null,
    productImageUrl: listing.previewImageUrl || listing.productImageUrl || listing.thumbnailUrl || listing.thumbnailAsset?.secureUrl || null,
  };
}

async function buildTaskSnapshot(listing) {
  return {
    listingSnapshot: listingSnapshot(listing),
    internalTemplateSnapshot: null,
  };
}

function mapById(items = [], idPicker = (item) => item && (item._id || item.id)) {
  return Object.fromEntries((items || [])
    .map((item) => [toId(idPicker(item)), item])
    .filter(([id]) => Boolean(id)));
}

function parseEmployeeCodeFromSku(sku) {
  const match = String(sku || '').trim().match(/^(J\d{3,})(?:[-_]|$)/i);
  return match ? match[1].toUpperCase() : null;
}

async function buildDtoOptions(tasks = [], { includeScores = false, batchOrderContext = false, table = false, workbench = false } = {}) {
  const assignedDesignerIds = uniqueIds(tasks.map((task) => task.assignedDesignerId));
  const requestedByAccountIds = uniqueIds(tasks.map((task) => task.requestedByAccountId));
  const accountIdsToFetch = uniqueIds([...assignedDesignerIds, ...requestedByAccountIds]);
  const shopIds = uniqueIds(tasks.map((task) => task.shopId));
  const listingIds = uniqueIds(tasks.map((task) => task.targetListingId || task.listingId));
  const submissionIds = uniqueIds(tasks.flatMap((task) => getSubmissions(task)
    .map((submission) => submission._id || submission.id)));
  const thumbnailAssetIds = uniqueIds(tasks.map((task) => (task.referenceAssetIds || [])[0]));
  const latestAssetIds = uniqueIds(tasks.map((task) => {
    const ids = task.submittedAssetIds || [];
    return ids.length ? ids[ids.length - 1] : null;
  }));
  const submissionAssetIds = uniqueIds(tasks.flatMap((task) => {
    const submissions = getSubmissions(task);
    const visible = table ? submissions.filter((submission) => submission.status !== 'REMOVED')
      .sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0)).slice(0, 1) : submissions;
    return visible.flatMap((submission) => [
    ...(submission.assetIds || []),
    submission.approvedAssetId,
    ]);
  }));
  const assetIds = uniqueIds([...thumbnailAssetIds, ...latestAssetIds, ...submissionAssetIds]);

  const [profiles, shops, assets, orderContexts, scores, listings] = await Promise.all([
    accountIdsToFetch.length ? hrPublic.listEmployeeProfilesByAccountIds(accountIdsToFetch) : [],
    shopIds.length && (batchOrderContext || workbench)
      ? shopPublic.findByIds(shopIds)
      : Promise.all(shopIds.map((shopId) => shopPublic.findById(shopId))),
    assetIds.length && typeof mediaPublic.getAssetsByIds === 'function'
      ? mediaPublic.getAssetsByIds(assetIds, { summary: table })
      : [],
    batchOrderContext
      ? productionPublic.listPsdBlockedTasksByListings(listingIds).then((rows) => listingIds.map((listingId) => {
        const matches = rows.filter((row) => row.listingId === listingId);
        const externalIds = uniqueIds(matches.map((row) => row.externalOrderId));
        return [listingId, { externalOrderId: externalIds[0] || null, blockedOrderCount: externalIds.length,
          productImageUrl: matches.map((row) => row.productImageUrl).find(Boolean) || null }];
      }))
      : Promise.all(listingIds.map(async (listingId) => {
        const blockedTasks = await productionPublic.listPsdBlockedTasksByListing(listingId);
        const externalOrderIds = uniqueIds((blockedTasks || []).map((task) => task.externalOrderId));
        return [listingId, { externalOrderId: externalOrderIds[0] || null,
          blockedOrderCount: externalOrderIds.length,
          productImageUrl: (blockedTasks || []).map((task) => task.productImageUrl).find(Boolean) || null }];
      })),
    includeScores && submissionIds.length ? scoreRepository.findBySubmissionIds(submissionIds) : [],
    listingIds.length ? catalogPublic.getListingsByIds(listingIds, { designSummary: table }) : [],
  ]);

  const allEmployeeCodes = uniqueIds([
    ...tasks.map((task) => parseEmployeeCodeFromSku(task.listingSnapshot?.sku)),
    ...(listings || []).map((listing) => parseEmployeeCodeFromSku(listing?.sku)),
  ].filter(Boolean));
  const sellerProfiles = allEmployeeCodes.length
    ? await hrPublic.listEmployeeProfilesByEmployeeCodes(allEmployeeCodes)
    : [];

  return {
    profilesByAccountId: mapById(profiles, (profile) => profile.accountId),
    profilesByEmployeeCode: mapById(sellerProfiles, (profile) => (profile.employeeCode ? String(profile.employeeCode).toUpperCase() : null)),
    listingsById: mapById(listings),
    shopsById: mapById(shops),
    assetsById: mapById(assets),
    orderContextByListingId: Object.fromEntries(orderContexts),
    scoresBySubmissionId: mapById(scores, (score) => score.submissionId),
    includeScores,
  };
}

async function loadTask(taskId, { allowIdea = false } = {}) {
  assertValidObjectId(taskId, 'taskId');
  const task = await repository.findById(taskId);
  if (!task) throw notFound('Design task not found');
  if (task.ideaScope === 'TEAM' && !allowIdea) throw forbidden();
  return task;
}

function assertStatus(task, allowedStatuses, action) {
  if (!allowedStatuses.includes(task.status)) {
    throw conflict(`Design task cannot be ${action} from ${task.status}`, {
      status: task.status,
      allowedStatuses,
    });
  }
}

function normalizeSubmission(submission = {}) {
  return {
    ...(submission._id ? { _id: submission._id } : {}),
    ...(submission.id && !submission._id ? { id: submission.id } : {}),
    version: submission.version,
    assetIds: uniqueIds(submission.assetIds),
    outputs: submission.outputs,
    submittedBy: submission.submittedBy || null,
    submittedAt: submission.submittedAt || null,
    note: submission.note || null,
    status: submission.status,
    approvedAssetId: submission.approvedAssetId || null,
    approvedBy: submission.approvedBy || null,
    approvedAt: submission.approvedAt || null,
    rejectedBy: submission.rejectedBy || null,
    rejectedAt: submission.rejectedAt || null,
    rejectReason: submission.rejectReason || null,
    removedBy: submission.removedBy || null,
    removedAt: submission.removedAt || null,
  };
}

function getSubmissions(task = {}) {
  const submissions = (task.submissions || []).map(normalizeSubmission);
  if (submissions.length) return submissions;
  const assetIds = uniqueIds(task.submittedAssetIds);
  if (!assetIds.length) return [];
  return [normalizeSubmission({
    version: 1,
    assetIds,
    submittedBy: task.submittedBy || null,
    submittedAt: task.submittedAt || null,
    note: task.note || null,
    status: task.status === designTaskStatuses.APPROVED
      ? designTaskSubmissionStatuses.APPROVED
      : designTaskSubmissionStatuses.SUBMITTED,
    approvedAssetId: task.approvedAssetId || null,
    approvedBy: task.approvedBy || null,
    approvedAt: task.approvedAt || null,
    rejectedBy: task.rejectedBy || null,
    rejectedAt: task.rejectedAt || null,
    rejectReason: task.rejectReason || null,
  })];
}

function nextSubmissionVersion(submissions = []) {
  return submissions.reduce((max, submission) => Math.max(max, Number(submission.version) || 0), 0) + 1;
}

function selectSubmittedSubmission(submissions = [], payload = {}) {
  const selected = payload.submissionId
    ? submissions.find((submission) => String(submission._id || submission.id) === String(payload.submissionId))
    : payload.version
      ? submissions.find((submission) => Number(submission.version) === Number(payload.version))
      : [...submissions].reverse().find((submission) => submission.status === designTaskSubmissionStatuses.SUBMITTED);

  if (!selected) throw validationError('Submitted submission not found');
  if (selected !== submissions.at(-1)) throw conflict('Only the latest submission can be reviewed');
  if (selected.status !== designTaskSubmissionStatuses.SUBMITTED) {
    throw conflict(`Submission cannot be reviewed from ${selected.status}`, { status: selected.status });
  }
  return selected;
}

function updateSubmission(submissions = [], target, patch = {}) {
  const targetId = String(target._id || target.id || '');
  return submissions.map((submission) => {
    const sameId = targetId && String(submission._id || submission.id || '') === targetId;
    const sameVersion = !targetId && Number(submission.version) === Number(target.version);
    return sameId || sameVersion ? { ...submission, ...patch } : submission;
  });
}

async function listTasks(query = {}, authContext, options) {
  if (query.taskType === designTaskTypes.IDEA) return idea.list(await idea.scopedQuery(query, authContext), authContext);
  return listListingTasks(query, authContext, options);
}

async function listListingTasks(query, authContext, { paginate = true, includePriorityTotals = false, includeDesignerTotals = false, maxLimit } = {}) {
  const scopedQuery = await applyOrderIdFilter(await applyReadAccessFilter(query, authContext));
  const sortByFileCount = query.sortBy === 'totalFileCount';
  const result = sortByFileCount || !paginate
    ? await repository.list(scopedQuery, { paginate: false })
    : maxLimit ? await repository.list(scopedQuery, { maxLimit }) : await repository.list(scopedQuery);
  const actionsFor = await taskActionsFor(authContext);
  if (authContext && !scopedQuery.sellerRequestedByAccountId) {
    await Promise.all(result.items.map((task) => assertCanReadTask(task, authContext, scopedQuery, actionsFor)));
  }
  const includeOrderCount = includePriorityTotals || includeDesignerTotals;
  const workbench = query.view === 'workbench';
  const table = workbench || query.view === 'table';
  const [scaleFileSummariesByChannel, pageDtoOptions] = await Promise.all([
    listScaleFileSummaries(result.items, scopedQuery, authContext, includeOrderCount),
    sortByFileCount ? null : buildDtoOptions(result.items, { batchOrderContext: true, table, workbench }),
  ]);
  let items = result.items;
  if (sortByFileCount) {
    const totalFor = (task) => {
      const listing = task.listingSnapshot;
      const identifier = listing?.salesChannelCode === 'ETSY' ? listing.etsyListingId : listing?.asin;
      const summary = scaleFileSummariesByChannel[listing?.salesChannelCode]?.[identifier];
      return task.taskType === designTaskTypes.PSD_TEMPLATE
        ? (includeOrderCount ? summary?.orderItemCount : summary?.totalFileCount) : undefined;
    };
    const direction = query.sortOrder === 'asc' ? 1 : -1;
    items = [...items].sort((left, right) => {
      const a = totalFor(left); const b = totalFor(right);
      if (a === undefined && b !== undefined) return 1;
      if (b === undefined && a !== undefined) return -1;
      return direction * ((a ?? 0) - (b ?? 0))
        || String(left.listingSnapshot?.asin || left.listingSnapshot?.etsyListingId || '')
          .localeCompare(String(right.listingSnapshot?.asin || right.listingSnapshot?.etsyListingId || ''))
        || String(left._id).localeCompare(String(right._id));
    });
    if (paginate) items = items.slice((result.page - 1) * result.limit, result.page * result.limit);
  }
  const response = toPaginatedResponse({
    ...result,
    items,
    dtoOptions: {
      actionsFor,
      ...(pageDtoOptions || await buildDtoOptions(items, { batchOrderContext: true, table, workbench })),
      scaleFileSummariesByChannel, table, workbench, viewerId: authContext?.accountId,
    },
  });
  if (includeOrderCount) response.priorityTotals = await summarizePsdPriorityTotals(items, scopedQuery);
  if (includeDesignerTotals) {
    Object.assign(response, await summarizePsdExportTotals(items, response.items, scopedQuery, response.priorityTotals[0]));
  }
  return response;
}

async function listScaleFileSummaries(items, scopedQuery, authContext, includeOrderCount) {
  const scaleFileSummariesByChannel = {};
  for (const [salesChannelCode, identifierField] of [['AMAZON', 'asin'], ['ETSY', 'etsyListingId']]) {
    const externalIds = uniqueIds(items.filter((task) => task.taskType === designTaskTypes.PSD_TEMPLATE
      && task.listingSnapshot?.salesChannelCode === salesChannelCode).map((task) => task.listingSnapshot[identifierField]));
    if (!externalIds.length) continue;
    const summaryQuery = { ...scopedQuery };
    if (!summaryQuery.sellerRequestedByAccountId && !hasFullRead(authContext)
      && !hasTeamQueueScope(authContext) && hasExplicitPermission(authContext, designPermissions.WORK)) {
      summaryQuery.assignedDesignerId = authContext.accountId;
    }
    const groups = salesChannelCode === 'AMAZON'
      ? await repository.listAsinGroups({ ...summaryQuery, asins: externalIds }, { paginate: false })
      : await repository.listListingGroups(summaryQuery, { paginate: false, salesChannelCode, externalIds });
    if (!authContext?.actionRbac && hasFullRead(authContext) && !scopedQuery.sellerRequestedByAccountId) {
      groups.items.forEach((group) => group.listings.forEach(({ shopId }) =>
        assertCanAccessShopAny(shopId, DESIGN_READ_SCOPE_PERMISSIONS, authContext)));
    }
    const counts = await summarizeListingFiles(groups.items, scopedQuery, includeOrderCount ? { includeOrderCount } : {});
    const summaries = scaleFileSummariesByChannel[salesChannelCode] = {};
    for (const group of groups.items) {
      const count = counts.get(group._id);
      const { totalFileCount, scaledFileCount, pendingFileCount } = toAsinSummaryDto(group, count);
      summaries[group._id] = { totalFileCount, scaledFileCount, pendingFileCount,
        ...(includeOrderCount ? { orderItemCount: count?.orderItemCount || 0 } : {}) };
    }
  }
  return scaleFileSummariesByChannel;
}

async function summarizeListingFiles(groups, scopedQuery, options = {}) {
  const { dateFrom, dateTo } = scopedQuery;
  let sellerCode;
  if (scopedQuery.sellerRequestedByAccountId) {
    const profile = await hrPublic.getEmployeeProfileByAccountId(scopedQuery.sellerRequestedByAccountId);
    sellerCode = String(profile?.employeeCode || '').trim().toUpperCase();
  }
  const counts = await productionPublic.summarizeScaleFilesByListings(
    groups.map((group) => ({ asin: group._id, listings: group.listings })),
    { sellerCode, ...(dateFrom || dateTo ? { dateFrom, dateTo } : {}), ...options },
  );
  return new Map(counts.map((row) => [row.asin, row]));
}

function psdTaskListing(task) {
  const listingId = toId(task.targetListingId || task.listingId);
  const shopId = toId(task.shopId);
  return listingId && shopId ? { listingId, shopId } : null;
}

async function summarizePsdPriorityTotals(tasks, scopedQuery) {
  const priorities = ['ALL', ...Object.values(designTaskPriorities).reverse()];
  const listingsByPriority = new Map(priorities.map((priority) => [priority, new Map()]));
  const taskCounts = new Map(priorities.map((priority) => [priority, 0]));
  for (const task of tasks) {
    const priority = task.priority || designTaskPriorities.NORMAL;
    taskCounts.set(priority, (taskCounts.get(priority) || 0) + 1);
    const listing = psdTaskListing(task);
    if (!listing) continue;
    const key = `${listing.shopId}:${listing.listingId}`;
    listingsByPriority.get(priority)?.set(key, listing);
    listingsByPriority.get('ALL').set(key, listing);
  }
  // A listing can appear in multiple priorities. Count its orders independently in each priority.
  return Promise.all([...listingsByPriority].map(async ([priority, listings]) => {
    const counts = listings.size ? await summarizeListingFiles([
      { _id: priority, listings: [...listings.values()] },
    ], scopedQuery, { includeOrderCount: true }) : new Map();
    const { orderCount = 0, orderItemCount = 0, pendingOrderItemCount = 0 } = counts.get(priority) || {};
    const taskCount = priority === 'ALL' ? tasks.length : taskCounts.get(priority);
    return [priority, orderItemCount, orderCount, orderItemCount - pendingOrderItemCount, pendingOrderItemCount, taskCount];
  }));
}

function newPsdSummaryGroup(name) {
  return { name, taskCount: 0, codes: new Set(), listings: new Map() };
}

async function psdSummaryRows(groups, scopedQuery) {
  const rows = [];
  for (const [id, group] of groups) {
    const counts = group.listings.size ? await summarizeListingFiles([
      { _id: id, listings: [...group.listings.values()] },
    ], scopedQuery, { includeOrderCount: true }) : new Map();
    const { orderItemCount = 0, pendingOrderItemCount = 0 } = counts.get(id) || {};
    rows.push([group.name, group.taskCount, group.codes.size,
      orderItemCount, orderItemCount - pendingOrderItemCount, pendingOrderItemCount]);
  }
  return rows;
}

async function summarizePsdExportTotals(tasks, taskDtos, scopedQuery, allPriorityTotals) {
  const byDesigner = new Map();
  const byPlatform = new Map();
  const unassigned = newPsdSummaryGroup('Unassigned');
  const allCodes = new Set();
  for (const [index, task] of tasks.entries()) {
    const taskDto = taskDtos[index];
    const designerId = toId(task.assignedDesignerId);
    const platform = taskDto.listing?.salesChannelCode || 'Unspecified';
    if (designerId && !byDesigner.has(designerId)) {
      byDesigner.set(designerId, newPsdSummaryGroup(designerName(taskDto.assignedDesigner) || designerId));
    }
    if (!byPlatform.has(platform)) byPlatform.set(platform, newPsdSummaryGroup(platform));
    const code = String(taskDto.listing?.asin || taskDto.listing?.etsyListingId || '').trim();
    const codeKey = code ? platform + ':' + code : null;
    if (codeKey) allCodes.add(codeKey);
    const listing = psdTaskListing(task);
    for (const group of [designerId ? byDesigner.get(designerId) : unassigned, byPlatform.get(platform)]) {
      group.taskCount += 1;
      if (codeKey) group.codes.add(codeKey);
      if (listing) group.listings.set(listing.shopId + ':' + listing.listingId, listing);
    }
  }

  // Priority All already counts the union of listings across the current export scope.
  const [, totalItems, , clearedItems, pendingItems, taskCount] = allPriorityTotals;
  const all = [taskCount, allCodes.size, totalItems, clearedItems, pendingItems];
  const designers = [...byDesigner.entries()].sort(([leftId, left], [rightId, right]) =>
    left.name.localeCompare(right.name) || leftId.localeCompare(rightId));
  const designerRows = await psdSummaryRows([...designers, ['UNASSIGNED', unassigned]], scopedQuery);
  const platforms = [...byPlatform.entries()].sort(([left], [right]) => left.localeCompare(right));
  const platformRows = platforms.length === 1 ? [[platforms[0][0], ...all]] : await psdSummaryRows(platforms, scopedQuery);
  return { designerTotals: [['All', ...all], ...designerRows], platformTotals: [['All', ...all], ...platformRows] };
}

async function listAsinSummary(query = {}, authContext) {
  const scopedQuery = await applyOrderIdFilter(await applyReadAccessFilter({
    ...query, taskType: designTaskTypes.PSD_TEMPLATE,
  }, authContext));
  if (!scopedQuery.sellerRequestedByAccountId && !hasFullRead(authContext)
    && !hasTeamQueueScope(authContext) && hasExplicitPermission(authContext, designPermissions.WORK)) {
    if (scopedQuery.assignedDesignerId && String(scopedQuery.assignedDesignerId) !== String(authContext?.accountId)) {
      scopedQuery.assignedDesignerIds = [];
    }
    scopedQuery.assignedDesignerId = authContext?.accountId;
  }
  const numericSort = ['taskCount', 'productionTaskCount', 'totalFileCount', 'scaledFileCount', 'pendingFileCount'].includes(query.sortBy);
  const result = await repository.listAsinGroups(scopedQuery, { paginate: !numericSort });
  if (hasFullRead(authContext) && !scopedQuery.sellerRequestedByAccountId) {
    result.items.forEach((group) => group.listings.forEach(({ shopId }) =>
      assertCanAccessShopAny(shopId, DESIGN_READ_SCOPE_PERMISSIONS, authContext)));
  }
  const byAsin = await summarizeListingFiles(result.items, scopedQuery);
  let items = result.items.map((group) => toAsinSummaryDto(group, byAsin.get(group._id)));
  if (numericSort) {
    const direction = query.sortOrder === 'desc' ? -1 : 1;
    items.sort((left, right) => direction * (left[query.sortBy] - right[query.sortBy])
      || left.asin.localeCompare(right.asin));
    items = items.slice((result.page - 1) * result.limit, result.page * result.limit);
  }
  return { items,
    ...(result.batchMatched && { batchMatched: result.batchMatched }),
    pagination: { page: result.page, limit: result.limit, total: result.total } };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csvRows(headers = [], rows = []) {
  return [
    headers.map(csvCell).join(','),
    ...rows.map((row) => row.map(csvCell).join(',')),
  ].join('\r\n').concat('\r\n');
}

function designerName(designer = null) {
  return designer?.fullName || designer?.id || null;
}

async function getPsdExportData(query, authContext, { includeDesignerTotals = false } = {}) {
  const { items, priorityTotals, designerTotals, platformTotals } = await listTasks({
    ...query, taskType: designTaskTypes.PSD_TEMPLATE, view: 'table',
  }, authContext, { paginate: false, includePriorityTotals: true, includeDesignerTotals });
  const headers = ['Product image URL', 'ASIN / Listing ID', 'SKU', 'Order items', 'Status',
    'Assigned', 'Priority', 'PSD status', 'Shop', 'Seller', 'Seller code', 'ASIN type'];
  const rows = items.map((task) => [
    task.listing?.productImageUrl || task.listing?.productImageFallbackUrl,
    task.listing?.asin || task.listing?.etsyListingId,
    task.listing?.sku,
    task.scaleFileSummary?.orderItemCount,
    task.status,
    designerName(task.assignedDesigner),
    task.priority,
    task.listing?.psdStatus,
    task.shop?.name,
    task.listing?.seller?.name,
    task.listing?.seller?.employeeCode,
    task.asinType,
  ]);
  return { headers, rows, priorityTotals, designerTotals, platformTotals };
}

const psdPriorityHeaders = ['Priority', 'Total order items', 'Total orders', 'Items with no pending scale', 'Items pending scale', 'Total PSD tasks'];

async function exportPsdTasksCsv(query = {}, authContext) {
  const { headers, rows, priorityTotals } = await getPsdExportData(query, authContext);
  return reportCsv(`psd-tasks-${new Date().toISOString().slice(0, 10)}.csv`, headers, [
    ...rows,
    [],
    psdPriorityHeaders,
    ...priorityTotals,
  ]);
}

async function exportPsdTasksXlsx(query = {}, authContext) {
  const { headers, rows, priorityTotals, designerTotals, platformTotals } = await getPsdExportData(query, authContext, { includeDesignerTotals: true });
  const writeExcelFile = require('write-excel-file/node');
  const heading = (values) => values.map((value) => ({ value, fontWeight: 'bold' }));
  const summaryMetrics = ['PSD tasks', 'ASINs / Listing IDs', 'Order items', 'Items with no pending scale', 'Items pending scale'];
  const summaryColumns = [28, 14, 20, 14, 29, 22].map((width) => ({ width }));
  const content = await writeExcelFile([
    {
      sheet: 'PSD Tasks',
      data: [heading(headers), ...rows],
      columns: [32, 20, 26, 18, 16, 24, 14, 14, 22, 24, 14, 14].map((width) => ({ width })),
      stickyRowsCount: 1,
    },
    {
      sheet: 'Priority Summary',
      data: [heading(psdPriorityHeaders), ...priorityTotals],
      columns: [16, 20, 16, 29, 22, 18].map((width) => ({ width })),
    },
    {
      sheet: 'Designer Summary',
      data: [heading(['Designer', ...summaryMetrics]), ...designerTotals],
      columns: summaryColumns,
      stickyRowsCount: 1,
    },
    {
      sheet: 'Platform Summary',
      data: [heading(['Platform', ...summaryMetrics]), ...platformTotals],
      columns: summaryColumns,
      stickyRowsCount: 1,
    },
  ]).toBuffer();
  return {
    filename: `psd-tasks-${new Date().toISOString().slice(0, 10)}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    content,
  };
}

async function exportTasksCsv(query = {}, authContext) {
  const result = await listListingTasks({ ...query, page: 1, limit: query.limit || 5000 }, authContext, { maxLimit: 5000 });
  const headers = [
    'Task ID',
    'Task type',
    'Status',
    'Priority',
    'Shop',
    'Channel',
    'ASIN / Listing ID',
    'SKU',
    'Designer',
    'Submissions',
    'Submitted at',
    'Approved at',
    'Rejected at',
    'Created at',
    'Updated at',
  ];
  const rows = (result.items || []).map((task) => [
    task.id,
    task.taskType,
    task.status,
    task.priority,
    task.shop?.name,
    task.listing?.salesChannelCode,
    task.listing?.asin || task.listing?.etsyListingId || task.targetListingId,
    task.listing?.sku,
    designerName(task.assignedDesigner),
    task.submissionCount,
    task.latestSubmission?.submittedAt,
    task.latestSubmission?.approvedAt,
    task.latestSubmission?.rejectedAt,
    task.createdAt,
    task.updatedAt,
  ]);

  return {
    filename: `design-tasks-${new Date().toISOString().slice(0, 10)}.csv`,
    contentType: 'text/csv; charset=utf-8',
    content: csvRows(headers, rows),
  };
}

async function listWorkScoreCandidates({ limit = 100, designTaskId } = {}) {
  if (designTaskId) assertValidObjectId(designTaskId, 'designTaskId');
  const tasks = await repository.listApprovedForWorkScore(limit, designTaskId);
  return tasks.flatMap((task) => getSubmissions(task)
    .filter((submission) => submission.status === designTaskSubmissionStatuses.APPROVED
      && submission.approvedAssetId && submission.submittedBy)
    .map(submission => designScoreInput(task, submission)));
}

async function withAssetFilenameFilter(query = {}) {
  const search = String(query.search || '').trim();
  if (!search) return query;
  return {
    ...query,
    matchingAssetIds: await mediaPublic.findAssetIdsByOriginalFilename(search),
  };
}

async function assetsByIdForRows(rows = [], assetIdPicker) {
  const assetIds = uniqueIds(rows.map(assetIdPicker));
  return mapById(assetIds.length ? await mediaPublic.getAssetsByIds(assetIds) : []);
}

async function listSubmissionScores(query = {}, authContext) {
  const scopedQuery = await applyReadAccessFilter({
    ...(await withAssetFilenameFilter(query)),
    taskType: designTaskTypes.PSD_TEMPLATE,
  }, authContext);
  const result = await scoreRepository.listPsdScoreRows(scopedQuery);
  const scorerIds = uniqueIds(result.items.map((row) => row.scoredBy));
  const [assetsById, scorerProfiles] = await Promise.all([
    assetsByIdForRows(result.items, (row) => row.assetId),
    scorerIds.length ? hrPublic.listEmployeeProfilesByAccountIds(scorerIds) : [],
  ]);
  const scorersByAccountId = mapById(scorerProfiles, (profile) => profile.accountId);
  return {
    ...result,
    items: result.items.map(
      (row) => toSubmissionScoreListItemDto(row, assetsById, scorersByAccountId),
    ),
  };
}

async function readDesignFiles(query, authContext, options) {
  const { designerId, ...taskQuery } = query;
  const scopedQuery = await applyReadAccessFilter({
    ...taskQuery,
    ...(designerId ? { assignedDesignerId: designerId } : {}),
  }, authContext, { fileReport: true });
  if (query.taskType && query.taskType !== scopedQuery.taskType) {
    return { items: [], total: 0, byRole: {}, submitters: [], ...normalizePagination(query),
      ...(query.batchSearch && { batchMatched: [] }) };
  }
  const search = String(query.search || '').trim();
  const matchingAssetIds = search ? await mediaPublic.findAssetIdsByOriginalFilename(search, MAX_REPORT_ROWS + 1) : [];
  assertReportSize(matchingAssetIds);
  const fileQuery = { ...scopedQuery, matchingAssetIds };
  const result = options
    ? await repository.listTaskFileLinks(fileQuery, options)
    : await repository.listTaskFileLinks(fileQuery);
  const { submitterIds = [], items, ...pagination } = result;
  if (options?.exportLimit) assertReportSize(items);
  const designerIds = uniqueIds([...submitterIds, ...items.flatMap((row) => [
    row.assignedDesignerId, row.fileLinks.submittedBy,
  ])]);
  const [assetsById, profiles] = await Promise.all([
    assetsByIdForRows(items, (row) => row.fileLinks.assetId),
    designerIds.length ? hrPublic.listEmployeeProfilesByAccountIds(designerIds) : [],
  ]);
  const profilesByAccountId = mapById(profiles, (profile) => profile.accountId);
  return {
    ...pagination,
    submitters: submitterIds.map((id) => ({
      id: String(id), name: profilesByAccountId[String(id)]?.fullName || null,
    })),
    items: items.map((row) => toPsdFileListItemDto({
      ...row,
      assignedDesignerName: profilesByAccountId[String(row.assignedDesignerId)]?.fullName || null,
      submitterName: profilesByAccountId[String(row.fileLinks.submittedBy)]?.fullName || null,
    }, assetsById)),
  };
}

async function listPsdFiles(query = {}, authContext) {
  return readDesignFiles({ ...query, taskType: designTaskTypes.PSD_TEMPLATE }, authContext);
}

async function listDesignFiles(query = {}, authContext) {
  return readDesignFiles(query, authContext);
}

async function exportDesignFilesCsv(query = {}, authContext) {
  const { items } = await readDesignFiles(query, authContext, { exportLimit: MAX_REPORT_ROWS + 1 });
  const headers = [
    'Asset ID', 'Filename', 'Role', 'Version', 'Submitted by', 'Assigned designer',
    'Linked at', 'Submitted at', 'Channel', 'Task ID', 'Task title', 'Task type', 'Task status', 'Listing code', 'Listing title',
  ];
  const rows = items.map(({ asset, role, submission, designer, linkedAt, listing, task }) => [
    asset?.id, asset?.originalFilename, role, submission.version, submission.submitter?.name,
    designer.name, linkedAt, submission.submittedAt, listing.salesChannelCode, task.id, task.title, task.taskType, task.status,
    listing.code, listing.title,
  ]);
  const assets = new Map(items.filter(({ asset }) => asset).map(({ asset }) => [asset.id, asset]));
  const psdFiles = [...assets.values()].filter((asset) => /\.psd$/i.test(asset.originalFilename || '')
    || ['image/vnd.adobe.photoshop', 'application/vnd.adobe.photoshop'].includes(asset.mimeType)).length;
  const byRole = new Map();
  for (const { asset, role } of items) {
    if (!byRole.has(role)) byRole.set(role, { files: new Set(), links: 0 });
    const group = byRole.get(role);
    if (asset) group.files.add(asset.id);
    group.links += 1;
  }
  return reportCsv('design-files.csv', headers, [
    ...rows,
    [],
    ['Metric', 'Total'],
    ['Total files', assets.size],
    ['Total PSD files', psdFiles],
    ['Total file links', items.length],
    ['Unavailable file links', items.filter(({ asset }) => !asset).length],
    ['Total design tasks', new Set(items.map(({ task }) => task.id)).size],
    [],
    ['Role', 'Files', 'File links'],
    ...[...byRole].map(([role, group]) => [role, group.files.size, group.links]),
  ]);
}

async function getTask(taskId, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.detail(task, authContext);
  await assertCanReadTask(task, authContext);
  return toDesignTaskDto(task, { actionsFor: await taskActionsFor(authContext), detail: true, ...(await buildDtoOptions([task], { includeScores: true })) });
}

async function listSubmissions(taskId, authContext) {
  return { items: (await getTask(taskId, authContext)).submissions || [] };
}

async function getWorkload(query = {}, authContext) {
  return repository.getWorkload(await applyOrderIdFilter(await applyReadAccessFilter(query, authContext)));
}

async function summarizeTasks(query = {}, authContext) {
  const workload = query.taskType === designTaskTypes.IDEA
    ? await repository.getWorkload(await idea.scopedQuery(query, authContext))
    : await getWorkload(query, authContext);
  const byStatus = workload.totals?.byStatus || {};
  return {
    total: Object.values(byStatus).reduce((sum, count) => sum + count, 0),
    requested: byStatus[designTaskStatuses.REQUESTED] || 0,
    open: byStatus[designTaskStatuses.OPEN] || 0,
    assigned: byStatus[designTaskStatuses.ASSIGNED] || 0,
    inProgress: byStatus[designTaskStatuses.IN_PROGRESS] || 0,
    submitted: byStatus[designTaskStatuses.SUBMITTED] || 0,
    approved: byStatus[designTaskStatuses.APPROVED] || 0,
    rejected: byStatus[designTaskStatuses.REJECTED] || 0,
    cancelled: byStatus[designTaskStatuses.CANCELLED] || 0,
    unassigned: workload.totals?.unassignedCount || 0,
    active: workload.totals?.activeCount || 0,
    byStatus,
    byTaskType: workload.totals?.byTaskType || {},
    byDesigner: workload.byDesigner || [],
    ...(workload.filters && { filterOptions: await idea.filterOptions(workload.filters) }),
  };
}

async function getAssignees(query = {}, authContext) {
  if (query.taskType === 'IDEA' && query.designTeamId) return idea.assignees(query, authContext);
  const { search, ...taskQuery } = normalizeQueryAliases(query);
  const accessFilter = await applyReadAccessFilter(taskQuery, authContext);
  const teamOnly = hasTeamScopedPermission(authContext, designPermissions.ASSIGN)
    && !(authContext.permissions || []).includes(designPermissions.ASSIGN);
  const accountIds = teamOnly ? await authPublic.listTeamScopedAccountIds(authContext, [designPermissions.ASSIGN]) : undefined;
  if (accountIds && !accountIds.length) return { items: [] };
  const [profiles, counts] = await Promise.all([
    hrPublic.listAssignableProfiles({ search, limit: 100, teamIds: await designTeamIds(), ...(accountIds && { accountIds }) }),
    repository.countActiveByDesigner(accessFilter),
  ]);
  const countByAccountId = Object.fromEntries((counts || [])
    .map((row) => [String(row.assignedDesignerId), row.activeTaskCount || 0]));

  return {
    items: (profiles || []).map((profile) => {
      const accountId = toId(profile.accountId);
      return {
        id: accountId,
        fullName: profile.fullName,
        avatarUrl: profile.avatarUrl || null,
        activeTaskCount: countByAccountId[accountId] || 0,
      };
    }),
  };
}

async function assertIdeaOutputUpload(taskId, authContext) {
  return idea.assertOutput(await loadTask(taskId, { allowIdea: true }), authContext);
}

async function authorizeIdeaUpload({ purpose, taskId }, authContext) {
  return purpose === 'IDEA_REFERENCE' ? idea.assertReference(authContext) : assertIdeaOutputUpload(taskId, authContext);
}

async function updateIdeaTask(taskId, payload, authContext) {
  return idea.edit(await loadTask(taskId, { allowIdea: true }), payload, authContext);
}

async function createTask(payload = {}, authContext) {
  if (payload.taskType === 'IDEA' && !payload.listingId) return idea.create(payload, authContext);
  if (hasExplicitPermission(authContext, designPermissions.IDEA_REQUEST)
    && !hasExplicitPermission(authContext, designPermissions.WRITE) && !authPublic.isSuperAdmin?.(authContext)) throw forbidden();
  assertTaskPayload(payload);
  if (payload.taskType === designTaskTypes.PSD_TEMPLATE) {
    throw conflict('PSD tasks must be requested from a Listing variant');
  }
  assertValidObjectId(payload.listingId, 'listingId');
  const listing = await catalogPublic.getListingById(payload.listingId);
  if (!listing) throw notFound('Listing not found');
  assertCanAccessShop(listing.shopId, designPermissions.WRITE, authContext);

  if (payload.sourceListingId) {
    assertValidObjectId(payload.sourceListingId, 'sourceListingId');
    const sourceListing = await catalogPublic.getListingById(payload.sourceListingId);
    if (!sourceListing) throw notFound('Source listing not found');
    assertCanAccessShop(sourceListing.shopId, designPermissions.READ, authContext);
  }

  if (payload.sourceInternalTemplateId) {
    assertValidObjectId(payload.sourceInternalTemplateId, 'sourceInternalTemplateId');
    const sourceTemplate = await catalogPublic.getInternalTemplateById(payload.sourceInternalTemplateId);
    if (!sourceTemplate) throw notFound('Source internal template not found');
  }

  const referenceAssetIds = await validateDesignAssets(payload.referenceAssetIds, pickId(listing.shopId),
    authContext, mediaPublic.assertMediaAssetExists);
  const expectedOutputs = expectedOutputsForTask(payload);

  const existing = await repository.findActiveByListingAndType(payload.listingId, payload.taskType);
  if (existing) throw conflict('Active design task already exists for this listing and task type');

  const snapshots = await buildTaskSnapshot(listing);
  const taskPayload = {
    listingId: payload.listingId,
    shopId: pickId(listing.shopId),
    productTypeGroupId: null,
    internalTemplateId: null,
    targetListingId: payload.listingId,
    sourceListingId: payload.sourceListingId || null,
    sourceInternalTemplateId: payload.sourceInternalTemplateId || null,
    taskType: payload.taskType,
    brief: payload.brief || null,
    referenceAssetIds,
    expectedOutputs,
    priority: payload.priority || designTaskPriorities.NORMAL,
    status: designTaskStatuses.REQUESTED,
    note: payload.note || null,
    orderId: payload.orderId || null,
    orderItemId: payload.orderItemId || null,
    requestedByAccountId: payload.requestedByAccountId || (authContext?.system ? null : authContext?.accountId) || null,
    requestNote: payload.requestNote || null,
    ...snapshots,
  };

  try {
    const created = await repository.create(taskPayload);
    await recordDesignOperation({
      action: 'DESIGN_TASK_CREATED',
      entityId: toId(created._id || created.id),
      shopId: created.shopId,
      authContext,
      metadata: { taskType: created.taskType, expectedOutputs: created.expectedOutputs || [] },
    });
    return toDesignTaskDto(created, { detail: true });
  } catch (error) {
    if (isDuplicateKey(error)) {
      throw conflict('Active design task already exists for this listing and task type');
    }
    throw error;
  }
}

function formatPsdTaskResult(task, created, includeCreated) {
  const dto = toDesignTaskDto(task, { detail: true });
  return includeCreated ? { task: dto, created } : dto;
}

async function createPsdTemplateTaskFromListingVariant(
  listingId,
  listingVariantId,
  payload = {},
  authContext,
  { includeCreated = false } = {},
) {
  assertValidObjectId(listingId, 'listingId');
  assertValidObjectId(listingVariantId, 'listingVariantId');
  const [listing, variant] = await Promise.all([
    catalogPublic.getListingById(listingId),
    catalogPublic.getListingVariantById(listingVariantId),
  ]);
  if (!listing) throw notFound('Listing not found');
  if (!variant || String(variant.listingId) !== String(listingId)) {
    throw notFound('Listing variant not found');
  }
  assertCanCreatePsdTask(listing, payload, authContext);
  if (variant.psdReadiness?.status !== PSD_MISSING_STATUS) {
    throw conflict('Listing variant PSD is not missing', { psdReadiness: variant.psdReadiness || null });
  }

  const existing = await repository.findActiveByListingVariantAndType(
    listingVariantId,
    designTaskTypes.PSD_TEMPLATE,
  );
  if (existing) {
    await assertCanReadTask(existing, authContext);
    return formatPsdTaskResult(existing, false, includeCreated);
  }

  const effectiveListing = {
    ...listing,
    productTypeGroupId: variant.productTypeGroup?.id || null,
    internalTemplateId: variant.internalTemplate?.id || null,
    productTypeName: variant.productTypeGroup?.name || null,
    psdStatus: variant.psdReadiness.status,
  };
  const snapshots = await buildTaskSnapshot(effectiveListing);
  snapshots.listingSnapshot = {
    ...snapshots.listingSnapshot,
    productTypeName: variant.productTypeGroup?.name || null,
    psdStatus: variant.psdReadiness.status,
  };
  const taskPayload = {
    listingId,
    listingVariantId,
    shopId: pickId(listing.shopId),
    productTypeGroupId: variant.productTypeGroup?.id || null,
    internalTemplateId: variant.internalTemplate?.id || null,
    targetListingId: listingId,
    taskType: designTaskTypes.PSD_TEMPLATE,
    priority: designTaskPriorities.NORMAL,
    status: designTaskStatuses.REQUESTED,
    note: payload.note || null,
    orderId: payload.orderId || null,
    orderItemId: payload.orderItemId || null,
    requestedByAccountId: payload.requestedByAccountId || (authContext?.system ? null : authContext?.accountId) || null,
    requestNote: payload.requestNote || null,
    ...snapshots,
  };

  try {
    const created = await repository.create(taskPayload);
    await recordDesignOperation({
      action: 'DESIGN_PSD_TASK_REQUESTED',
      entityId: toId(created._id || created.id),
      shopId: created.shopId,
      authContext,
      metadata: { listingId, listingVariantId, taskType: created.taskType },
    });
    return formatPsdTaskResult(created, true, includeCreated);
  } catch (error) {
    if (isDuplicateKey(error)) {
      const concurrentTask = await repository.findActiveByListingVariantAndType(
          listingVariantId,
          designTaskTypes.PSD_TEMPLATE,
      );
      await assertCanReadTask(concurrentTask, authContext);
      return formatPsdTaskResult(concurrentTask, false, includeCreated);
    }
    throw error;
  }
}

async function createPsdTemplateTaskFromListing(
  listingId,
  payload = {},
  authContext,
  { includeCreated = false } = {},
) {
  assertValidObjectId(listingId, 'listingId');
  const listing = await catalogPublic.getListingById(listingId);
  if (!listing) throw notFound('Listing not found');
  assertCanCreatePsdTask(listing, payload, authContext);
  if (listing.defaultPsdTemplateAssetId) {
    throw conflict('Listing PSD is not missing');
  }

  const existing = await repository.findActiveByListingAndType(
    listingId,
    designTaskTypes.PSD_TEMPLATE,
  );
  if (existing) {
    await assertCanReadTask(existing, authContext);
    return formatPsdTaskResult(existing, false, includeCreated);
  }

  const snapshots = await buildTaskSnapshot({
    ...listing,
    psdStatus: PSD_MISSING_STATUS,
  });
  snapshots.listingSnapshot = {
    ...snapshots.listingSnapshot,
    psdStatus: PSD_MISSING_STATUS,
  };

  const taskPayload = {
    listingId,
    listingVariantId: null,
    shopId: pickId(listing.shopId),
    productTypeGroupId: null,
    internalTemplateId: null,
    targetListingId: listingId,
    taskType: designTaskTypes.PSD_TEMPLATE,
    priority: payload.priority || designTaskPriorities.NORMAL,
    status: designTaskStatuses.REQUESTED,
    note: payload.note || null,
    orderId: payload.orderId || null,
    orderItemId: payload.orderItemId || null,
    requestedByAccountId: payload.requestedByAccountId || (authContext?.system ? null : authContext?.accountId) || null,
    requestNote: payload.requestNote || null,
    ...snapshots,
  };

  try {
    const created = await repository.create(taskPayload);
    await recordDesignOperation({
      action: 'DESIGN_TASK_CREATED',
      entityId: toId(created._id || created.id),
      shopId: created.shopId,
      authContext,
      metadata: { taskType: created.taskType, expectedOutputs: created.expectedOutputs || [] },
    });
    return formatPsdTaskResult(created, true, includeCreated);
  } catch (error) {
    if (isDuplicateKey(error)) {
      const concurrentTask = await repository.findActiveByListingAndType(
        listingId,
        designTaskTypes.PSD_TEMPLATE,
      );
      await assertCanReadTask(concurrentTask, authContext);
      return formatPsdTaskResult(concurrentTask, false, includeCreated);
    }
    throw error;
  }
}

async function createPsdTemplateTask(payload = {}, authContext) {
  const listingId = String(payload.listingId || '');
  const listingVariantId = payload.listingVariantId ? String(payload.listingVariantId) : null;
  if (!listingId) throw validationError('listingId is required');

  const existing = listingVariantId
    ? await repository.findActiveByListingVariantAndType(listingVariantId, designTaskTypes.PSD_TEMPLATE)
    : await repository.findActiveByListingAndType(listingId, designTaskTypes.PSD_TEMPLATE);
  if (existing) {
    await assertCanReadTask(existing, authContext);
    return { task: toDesignTaskDto(existing, { detail: true }), created: false };
  }

  return listingVariantId
    ? createPsdTemplateTaskFromListingVariant(listingId, listingVariantId, payload, authContext, { includeCreated: true })
    : createPsdTemplateTaskFromListing(listingId, payload, authContext, { includeCreated: true });
}

async function findActivePsdListingIds(listingIds = []) {
  return repository.findActiveListingIdsByType(listingIds, designTaskTypes.PSD_TEMPLATE);
}

async function recheckProductionAfterPsdApproval(task, authContext = {}) {
  const warnings = [];
  try {
    await mappingPublic.recheckBlockedFulfillmentPlansForListingVariant(
      task.targetListingId || task.listingId,
      task.productTypeGroupId,
      { system: true, source: 'DESIGN_TASK', accountId: authContext?.accountId || null },
    );
  } catch (error) {
    warnings.push({
      code: 'MAPPING_RECHECK_FAILED',
      orderItemId: null,
      message: error.message || 'Mapping recheck failed',
    });
  }
  try {
    const targets = await productionPublic.listPsdBlockedTasksByListing(task.targetListingId || task.listingId);
    const results = await Promise.allSettled((targets || []).map((target) => (
      productionPublic.createOrRecheckTaskForOrderItem(target.orderItemId, {
        system: true,
        source: 'DESIGN_TASK',
        accountId: authContext?.accountId || null,
      })
    )));
    warnings.push(...results
      .map((result, index) => (result.status === 'rejected' ? {
        code: 'PRODUCTION_RECHECK_FAILED',
        productionTaskId: targets[index]?.id || null,
        orderItemId: targets[index]?.orderItemId || null,
        message: result.reason?.message || 'Production recheck failed',
      } : null))
      .filter(Boolean));
  } catch (error) {
    warnings.push({
      code: 'PRODUCTION_RECHECK_FAILED',
      productionTaskId: null,
      orderItemId: null,
      message: error.message || 'Production recheck failed',
    });
  }
  return warnings;
}

async function assignTask(taskId, payload = {}, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'ASSIGN', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  if (authContext?.actionRbac) {
    await assertActionTask(task, authContext, payload.assignedDesignerId);
  } else {
    const self = String(payload.assignedDesignerId).toLowerCase() === String(authContext.accountId).toLowerCase();
    await requireAction(task, authContext, self ? 'SELF_ASSIGN' : 'ASSIGN');
    if (!self && !authPublic.canAccessScope(authContext, designPermissions.ASSIGN, { scopeType: 'shop', scopeId: task.shopId })) {
      const members = await authPublic.listTeamScopedAccountIds(authContext, [designPermissions.ASSIGN]);
      if (!members.includes(String(payload.assignedDesignerId))) throw forbidden();
    }
  }
  assertStatus(task, [designTaskStatuses.REQUESTED, designTaskStatuses.OPEN, designTaskStatuses.ASSIGNED], 'assigned');
  if (task.status === designTaskStatuses.ASSIGNED
    && toId(task.assignedDesignerId) === toId(payload.assignedDesignerId)) {
    return toDesignTaskDto(task, { detail: true });
  }
  await assertAssignableDesigner(payload.assignedDesignerId);
  const updated = await repository.updateById(taskId, {
    assignedDesignerId: payload.assignedDesignerId,
    assignedAt: task.assignedAt || new Date(),
    note: Object.prototype.hasOwnProperty.call(payload, 'note') ? payload.note || null : task.note || null,
    status: designTaskStatuses.ASSIGNED,
  }, {
    status: task.status,
    assignedDesignerId: task.assignedDesignerId || null,
    startedAt: null,
  });
  if (!updated) throw conflict('Task changed or was already claimed. Refresh before assigning again.');
  await recordDesignOperation({
    action: 'DESIGN_TASK_ASSIGNED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { assignedDesignerId: { from: toId(task.assignedDesignerId), to: toId(payload.assignedDesignerId) } },
  });
  await designNotificationService.notifyAccount({
    recipientAccountId: payload.assignedDesignerId,
    actorAccountId: authContext?.accountId || null,
    task: updated,
    type: 'DESIGN_TASK_ASSIGNED',
    title: 'Design task assigned',
    message: 'You were assigned a design task.',
    deduplicationScope: updated.updatedAt ? new Date(updated.updatedAt).toISOString() : updated.status,
  });
  if (task.assignedDesignerId && toId(task.assignedDesignerId) !== toId(payload.assignedDesignerId)) {
    await designNotificationService.notifyAccount({
      recipientAccountId: task.assignedDesignerId,
      actorAccountId: authContext?.accountId || null,
      task: updated,
      type: 'DESIGN_TASK_REASSIGNED',
      title: 'Design task reassigned',
      message: 'This design task has been reassigned to another member. You are no longer assigned to it.',
      deduplicationScope: updated.updatedAt ? new Date(updated.updatedAt).toISOString() : updated.status,
    });
  }
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

async function updateTaskPriority(taskId, priority, authContext) {
  const task = await loadTask(taskId);
  if (authContext?.actionRbac) {
    await assertActionTask(task, authContext);
  } else if (hasPermission(authContext, designPermissions.WRITE)) {
    assertCanAccessShop(task.shopId, designPermissions.WRITE, authContext);
  } else {
    await assertCanAccessPsdRequesterTask(task, authContext);
  }
  assertStatus(task, [
    designTaskStatuses.REQUESTED,
    designTaskStatuses.OPEN,
    designTaskStatuses.ASSIGNED,
    designTaskStatuses.IN_PROGRESS,
    designTaskStatuses.SUBMITTED,
    designTaskStatuses.REJECTED,
  ], 'reprioritized');
  const updated = await transitionTask(task, { priority });
  await recordDesignOperation({
    action: 'DESIGN_TASK_PRIORITY_UPDATED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { priority: { from: task.priority, to: priority } },
  });
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

async function bulkAssignTasks(payload = {}, authContext) {
  const assigned = [];
  const failed = [];

  for (const taskId of payload.taskIds || []) {
    try {
      assigned.push(await assignTask(taskId, {
        assignedDesignerId: payload.assignedDesignerId,
      }, authContext));
    } catch (error) {
      failed.push({ taskId, code: error.code || 'ASSIGN_FAILED', message: error.message });
    }
  }

  return { assigned, failed };
}

async function startTask(taskId, payload = {}, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'START', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  await requireAction(task, authContext, 'START');
  assertStatus(task, [designTaskStatuses.ASSIGNED], 'started');
  const updated = await repository.updateById(taskId, {
    note: Object.prototype.hasOwnProperty.call(payload, 'note') ? payload.note || null : task.note || null,
    startedAt: task.startedAt || new Date(),
    status: designTaskStatuses.IN_PROGRESS,
  }, {
    status: designTaskStatuses.ASSIGNED,
    assignedDesignerId: task.assignedDesignerId || null,
    startedAt: null,
  });
  if (!updated) throw conflict('Task changed or was reassigned. Refresh before claiming again.');
  await recordDesignOperation({
    action: 'DESIGN_TASK_STARTED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { status: { from: task.status, to: designTaskStatuses.IN_PROGRESS } },
  });
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

async function submitTask(taskId, payload = {}, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'SUBMIT', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  await requireAction(task, authContext, 'SUBMIT');
  assertStatus(task, [designTaskStatuses.IN_PROGRESS, designTaskStatuses.REJECTED], 'submitted');
  const submittedAssetIds = uniqueIds(payload.submittedAssetIds);
  if (!submittedAssetIds.length) throw validationError('submittedAssetIds is required');
  const outputs = await validateOutputs(task, submittedAssetIds, payload.outputs);
  const submissions = getSubmissions(task);
  const submittedAt = new Date();

  const updated = await transitionTask(task, {
    submittedAssetIds,
    submittedBy: authContext?.accountId || null,
    submittedAt,
    note: Object.prototype.hasOwnProperty.call(payload, 'note') ? payload.note || null : task.note || null,
    rejectReason: null,
    submissions: [
      ...submissions,
      {
        version: nextSubmissionVersion(submissions),
        assetIds: submittedAssetIds,
        outputs,
        submittedBy: authContext?.accountId || null,
        submittedAt,
        note: payload.note || null,
        status: designTaskSubmissionStatuses.SUBMITTED,
      },
    ],
    status: designTaskStatuses.SUBMITTED,
  });
  await recordDesignOperation({
    action: 'DESIGN_TASK_SUBMITTED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { status: { from: task.status, to: designTaskStatuses.SUBMITTED } },
    metadata: { submittedAssetCount: submittedAssetIds.length },
  });
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

const SELF_APPROVE_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'DESIGN_LEADER']);

function canSelfApproveSubmission(authContext = {}) {
  if (authPublic.isGlobalAdmin?.(authContext) || authPublic.isSuperAdmin?.(authContext)) {
    return true;
  }
  const isActive = (scope) => (authPublic.isScopeActive ? authPublic.isScopeActive(scope) : true);
  const scopes = authContext.scopes?.length
    ? authContext.scopes
    : (authContext.actionGrants?.scopes || []);
  const grantedRoles = [
    ...(authContext.roles || []),
    ...scopes.filter(isActive).flatMap((scope) => scope.roles || []),
  ];
  return grantedRoles.some((role) => SELF_APPROVE_ROLES.has(String(role).toUpperCase()));
}

async function approveTask(taskId, payload = {}, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'APPROVE', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  await requireAction(task, authContext, 'APPROVE');
  assertStatus(task, [designTaskStatuses.SUBMITTED], 'approved');
  const approvedAssetId = String(payload.approvedAssetId || '');
  const submissions = getSubmissions(task);
  const submission = selectSubmittedSubmission(submissions, payload);
  if (
    authContext?.actionRbac
    && String(submission.submittedBy) === String(authContext.accountId)
    && !canSelfApproveSubmission(authContext)
  ) {
    throw forbidden();
  }
  if (!(submission.assetIds || []).map(String).includes(approvedAssetId)) {
    throw validationError('approvedAssetId must be one of submittedAssetIds');
  }
  await assertMediaAssetsReady(submission.assetIds);

  let shouldUpdateListingPsd = task.taskType === designTaskTypes.PSD_TEMPLATE
    || (
      task.taskType === designTaskTypes.CLONE
      && (task.expectedOutputs || []).includes(designTaskOutputTypes.PSD_TEMPLATE)
    );
  if (!shouldUpdateListingPsd && task.taskType === designTaskTypes.CLONE) {
    shouldUpdateListingPsd = isPsdLikeAsset(await mediaPublic.getAsset(approvedAssetId));
  }
  if (shouldUpdateListingPsd && submission.outputs?.length
    && !submission.outputs.some(file => file.kind === 'PSD' && String(file.assetId) === approvedAssetId)) {
    throw validationError('The listing template must be a submitted PSD file');
  }
  const targetListingId = task.targetListingId || task.listingId;

  const approvedAt = new Date();
  const approval = {
    approvedAssetId,
    approvedBy: authContext?.accountId || null,
    approvedAt,
    submissions: updateSubmission(submissions, submission, {
      status: designTaskSubmissionStatuses.APPROVED,
      approvedAssetId,
      approvedBy: authContext?.accountId || null,
      approvedAt,
    }),
    status: designTaskStatuses.APPROVED,
  };
  let updated;
  if (shouldUpdateListingPsd) {
    // Reserve this submission before the Catalog write so a concurrent reject or cancel cannot win.
    const reviewLockUntil = new Date(Date.now() + 5 * 60_000);
    await transitionTask(task, { reviewLockUntil });
    const reservation = { status: designTaskStatuses.SUBMITTED, reviewLockUntil };
    try {
      const context = { source: 'DESIGN_TASK', taskId, accountId: authContext.accountId };
      if (task.listingVariantId) {
        await catalogPublic.setListingVariantPsdTemplateAsset(task.listingVariantId, approvedAssetId, context);
      } else {
        await catalogPublic.setListingPsdTemplateAsset(targetListingId, approvedAssetId, context);
      }
    } catch (error) {
      await repository.updateById(taskId, { reviewLockUntil: null }, reservation);
      throw error;
    }
    updated = await repository.updateById(taskId, { ...approval, reviewLockUntil: null }, reservation);
    if (!updated) throw conflict('Review changed while updating the listing');
  } else {
    updated = await transitionTask(task, approval);
  }
  const submissionId = toId(submission._id || submission.id);
  const updatedSubmission = getSubmissions(updated).find((candidate) => (
    submissionId
      ? toId(candidate._id || candidate.id) === submissionId
      : Number(candidate.version) === Number(submission.version)
  ));
  let scoreWarning = null;
  if (updatedSubmission?.status === designTaskSubmissionStatuses.APPROVED) {
    try {
      await workScorePublic.recordDesignSubmissionScore({
        ...designScoreInput(updated, updatedSubmission),
        scoredBy: authContext?.accountId || null,
        scoredAt: approvedAt,
      });
    } catch (error) {
      logger.error('design_work_score_creation_failed', { taskId: toId(updated._id || updated.id), error });
      scoreWarning = { code: 'SCORE_CREATION_FAILED' };
    }
  }
  const updatedSubmissionId = toId(updatedSubmission?._id || updatedSubmission?.id);
  const scoresBySubmissionId = updatedSubmissionId
    ? mapById(await scoreRepository.findBySubmissionIds([updatedSubmissionId]), (item) => item.submissionId)
    : {};
  const dto = toDesignTaskDto(updated, { detail: true, includeScores: true, scoresBySubmissionId });

  if (shouldUpdateListingPsd) {
    const warnings = await recheckProductionAfterPsdApproval(task, authContext);
    if (warnings.length) dto.warnings = warnings;
  }
  if (scoreWarning) dto.warnings = [...(dto.warnings || []), scoreWarning];
  await recordDesignOperation({
    action: 'DESIGN_TASK_APPROVED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { status: { from: task.status, to: designTaskStatuses.APPROVED } },
    metadata: { approvedAssetId, submissionId: updatedSubmissionId },
  });
  await designNotificationService.notifyAccount({
    recipientAccountId: updatedSubmission?.submittedBy || updated.submittedBy,
    actorAccountId: authContext?.accountId || null,
    task: updated,
    type: 'DESIGN_TASK_APPROVED',
    title: 'Design task approved',
    message: 'Your design submission was approved.',
    deduplicationScope: updatedSubmissionId || approvedAssetId,
  });

  return dto;
}

async function rejectTask(taskId, payload = {}, authContext) {
  const rejectReason = String(payload.rejectReason || '').trim();
  if (!rejectReason) throw validationError('rejectReason is required');
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'REJECT', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  await requireAction(task, authContext, 'REJECT');
  assertStatus(task, [designTaskStatuses.SUBMITTED], 'rejected');
  const submissions = getSubmissions(task);
  const submission = selectSubmittedSubmission(submissions, payload);
  const rejectedAt = new Date();

  const updated = await transitionTask(task, {
    rejectedBy: authContext?.accountId || null,
    rejectedAt,
    rejectReason,
    submissions: updateSubmission(submissions, submission, {
      status: designTaskSubmissionStatuses.REJECTED,
      rejectedBy: authContext?.accountId || null,
      rejectedAt,
      rejectReason,
    }),
    status: designTaskStatuses.REJECTED,
  });
  await recordDesignOperation({
    action: 'DESIGN_TASK_REJECTED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { status: { from: task.status, to: designTaskStatuses.REJECTED } },
    metadata: { submissionId: toId(submission._id || submission.id), reasonProvided: true },
  });
  await designNotificationService.notifyAccount({
    recipientAccountId: submission.submittedBy || task.submittedBy || task.assignedDesignerId,
    actorAccountId: authContext?.accountId || null,
    task: updated,
    type: 'DESIGN_TASK_REJECTED',
    title: 'Design task rejected',
    message: 'Your design submission needs changes.',
    deduplicationScope: toId(submission._id || submission.id),
  });
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

async function cancelTask(taskId, payload = {}, authContext) {
  const task = await loadTask(taskId, { allowIdea: true });
  if (task.ideaScope === 'TEAM') return idea.transition(task, 'CANCEL', payload, authContext);
  if (payload.revision !== undefined) throw validationError('Revision is only valid for team Ideas');
  await requireAction(task, authContext, 'CANCEL');
  if (!payload.cancelReason?.trim()) throw validationError('Cancellation reason is required');
  assertStatus(task, [
    designTaskStatuses.OPEN,
    designTaskStatuses.REQUESTED,
    designTaskStatuses.ASSIGNED,
    designTaskStatuses.IN_PROGRESS,
    designTaskStatuses.SUBMITTED,
    designTaskStatuses.REJECTED,
  ], 'cancelled');
  const updated = await transitionTask(task, {
    cancelledBy: authContext?.accountId || null,
    cancelledAt: new Date(),
    cancelReason: payload.cancelReason.trim(),
    status: designTaskStatuses.CANCELLED,
  });
  await recordDesignOperation({
    action: 'DESIGN_TASK_CANCELLED',
    entityId: taskId,
    shopId: task.shopId,
    authContext,
    changes: { status: { from: task.status, to: designTaskStatuses.CANCELLED } },
    metadata: { cancelReason: payload.cancelReason.trim() },
  });
  await designNotificationService.notifyAccount({
    recipientAccountId: task.assignedDesignerId,
    actorAccountId: authContext?.accountId || null,
    task: updated,
    type: 'DESIGN_TASK_CANCELLED',
    title: 'Design task cancelled',
    message: 'An assigned design task was cancelled.',
    deduplicationScope: updated.updatedAt ? new Date(updated.updatedAt).toISOString() : updated.status,
  });
  return toDesignTaskDto(updated, { detail: true, actionsFor: await taskActionsFor(authContext) });
}

async function cancelAutoRequestedPsdTasksForListing(listingId, payload = {}, authContext = {}) {
  if (!listingId || typeof repository.findCancelableAutoRequestedPsdTasksByListing !== 'function') {
    return [];
  }
  const candidates = await repository.findCancelableAutoRequestedPsdTasksByListing(listingId);
  if (!candidates.length) return [];

  const systemAuthContext = {
    ...authContext,
    system: true,
    source: authContext?.source || 'ORDER_CANCEL',
  };
  const cancelReason = payload.cancelReason || 'Associated order item cancelled';
  const cancelled = [];

  for (const task of candidates) {
    const taskId = toId(task._id || task.id);
    if (!taskId) continue;
    try {
      cancelled.push(await cancelTask(taskId, { cancelReason }, systemAuthContext));
    } catch (error) {
      if (error?.code !== errorCodes.CONFLICT_ERROR) {
        logger.info('Auto-cancel PSD task skipped for listing', {
          listingId: String(listingId),
          taskId,
          error: error?.message,
        });
      }
    }
  }
  return cancelled;
}

async function canReadApprovedPsdAsset(assetId, authContext = {}) {
  if (!assetId || !authContext.accountId) return false;
  try {
    const query = await applyReadAccessFilter({ taskType: designTaskTypes.PSD_TEMPLATE }, authContext);
    const task = await repository.findApprovedPsdTaskByAsset(assetId, query);
    if (!task) return false;
    // Seller ownership narrows task visibility but cannot replace the media grant for its scope.
    if (authPublic.personalSellerAccountId?.(authContext)) await assertActionTask(task, authContext);
    await assertCanReadTask(task, authContext);
    return true;
  } catch (error) {
    if (error.statusCode === httpStatus.FORBIDDEN) return false;
    throw error;
  }
}

async function canReadSellerAsset(assetId, authContext) {
  if (!hasExplicitPermission(authContext, designPermissions.READ) && !hasPsdRequesterPermission(authContext)) return false;
  const scope = await sellerPsdScope(authContext);
  if (!scope) return false;
  return Boolean(await repository.findTaskReferencingAsset(assetId, { ...scope, taskType: designTaskTypes.PSD_TEMPLATE }));
}

module.exports = {
  applyReadAccessFilter,
  getIdeaOptions: idea.getIdeaOptions,
  authorizeIdeaUpload, assertIdeaOutputUpload, canReadIdeaAsset: idea.canReadIdeaAsset,
  updateIdeaTask,
  listAsinSummary,
  canReadSellerAsset,
  canReadApprovedPsdAsset,
  approveTask,
  assignTask,
  bulkAssignTasks,
  cancelAutoRequestedPsdTasksForListing,
  cancelTask,
  createPsdTemplateTask,
  createPsdTemplateTaskFromListing,
  createPsdTemplateTaskFromListingVariant,
  createTask,
  exportPsdTasksCsv,
  exportPsdTasksXlsx,
  exportTasksCsv,
  getAssignees,
  getTask,
  findActivePsdListingIds,
  getWorkload,
  listSubmissions,
  listSubmissionScores,
  listWorkScoreCandidates,
  listPsdFiles,
  listDesignFiles,
  exportDesignFilesCsv,
  listTasks,
  rejectTask,
  startTask,
  submitTask,
  summarizeTasks,
  updateTaskPriority,
};
