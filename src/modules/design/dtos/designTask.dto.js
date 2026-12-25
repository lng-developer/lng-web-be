const {
  activeDesignTaskStatuses,
  designTaskPriorities,
  designTaskStatuses,
  designTaskTypes,
} = require('../constants/design.constants');
const { toScoreDto } = require('./designSubmissionScore.dto');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    id: toId(snapshot.id || snapshot._id),
    sku: snapshot.sku || null,
    title: snapshot.title || null,
    salesChannelCode: snapshot.salesChannelCode || null,
    asin: snapshot.asin || null,
    etsyListingId: snapshot.etsyListingId || null,
    code: snapshot.code || null,
    name: snapshot.name || null,
    status: snapshot.status || null,
    psdStatus: snapshot.psdStatus || null,
    productTypeName: snapshot.productTypeName || null,
    productImageUrl: snapshot.productImageUrl || null,
  };
}

function toAssetDto(asset) {
  if (!asset) return null;
  const id = toId(asset._id || asset.id);
  return {
    id,
    originalFilename: asset.originalFilename || null,
    mimeType: asset.mimeType || null,
    size: asset.size ?? null,
    downloadUrl: id ? `/api/media/assets/${id}/download` : null,
    createdAt: asset.createdAt || null,
  };
}

function toProfileDto(profile, accountId) {
  if (!accountId) return null;
  return {
    id: accountId,
    fullName: profile?.fullName || null,
    avatarUrl: profile?.avatarUrl || null,
  };
}

function toShopRef(shop, shopId) {
  if (!shopId) return null;
  return {
    id: shopId,
    name: shop?.name || null,
  };
}

function latestByVersion(items = [], predicate = () => true) {
  return [...items]
    .filter(predicate)
    .sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0))[0] || null;
}

function buildSubmissions(task = {}) {
  if ((task.submissions || []).length) return task.submissions;
  if (!(task.submittedAssetIds || []).length) return [];
  return [{
    version: 1,
    assetIds: task.submittedAssetIds,
    submittedBy: task.submittedBy || null,
    submittedAt: task.submittedAt || null,
    note: task.note || null,
    status: task.status === designTaskStatuses.APPROVED ? 'APPROVED' : 'SUBMITTED',
    approvedAssetId: task.approvedAssetId || null,
    approvedBy: task.approvedBy || null,
    approvedAt: task.approvedAt || null,
    rejectedBy: task.rejectedBy || null,
    rejectedAt: task.rejectedAt || null,
    rejectReason: task.rejectReason || null,
  }];
}

function buildHistory(task = {}, submissions = []) {
  const history = [
    { action: 'Created', at: task.createdAt || null },
    { action: 'Assigned', at: task.assignedAt || null },
    { action: 'Started', at: task.startedAt || null },
    { action: 'Cancelled', at: task.cancelledAt || null, reason: task.cancelReason || null },
  ];

  submissions.forEach((submission) => {
    history.push(
      { action: `Submitted (v${submission.version || 1})`, at: submission.submittedAt || null },
      { action: `Approved (v${submission.version || 1})`, at: submission.approvedAt || null },
      { action: `Rejected (v${submission.version || 1})`, at: submission.rejectedAt || null },
      { action: `Submission removed (v${submission.version || 1})`, at: submission.removedAt || null },
    );
  });

  return history
    .filter((entry) => entry.at)
    .sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime());
}

function toSubmissionDto(submission = {}, assetsById = {}, scoresBySubmissionId = {}, includeScores = false) {
  const assetIds = (submission.assetIds || []).map(toId);
  const submissionId = toId(submission._id || submission.id);
  return {
    id: submissionId,
    version: submission.version || null,
    approvedAsSet: Boolean(submission.approvedAssetId && submission.outputs?.length),
    status: submission.status || null,
    assetIds,
    assets: assetIds.map((assetId) => toAssetDto(assetsById[assetId])).filter(Boolean),
    submittedBy: toId(submission.submittedBy),
    submittedAt: submission.submittedAt || null,
    note: submission.note || null,
    approvedAssetId: toId(submission.approvedAssetId),
    approvedAsset: toAssetDto(assetsById[toId(submission.approvedAssetId)]),
    approvedBy: toId(submission.approvedBy),
    approvedAt: submission.approvedAt || null,
    rejectedBy: toId(submission.rejectedBy),
    rejectedAt: submission.rejectedAt || null,
    rejectReason: submission.rejectReason || null,
    removedBy: toId(submission.removedBy),
    removedAt: submission.removedAt || null,
    ...(includeScores ? { score: toScoreDto(scoresBySubmissionId[submissionId]) } : {}),
  };
}

function toIdeaDto(task, { profiles, teams, assets, detail, allowedActions, readWork }) {
  const requestedByAccountId = toId(task.requestedByAccountId);
  const assignedDesignerId = toId(task.assignedDesignerId);
  const references = (task.referenceAssetIds || []).map(toId);
  const asset = id => toAssetDto(assets[toId(id)]);
  const submissions = (task.submissions || []).map(submission => {
    const visible = readWork || submission.status === 'APPROVED'
      || (submission.status === 'SUBMITTED' && allowedActions.includes('APPROVE'));
    const dto = toSubmissionDto(visible ? submission : { ...submission, assetIds: [], note: null }, assets);
    return {
      ...dto,
      outputs: visible ? (submission.outputs || []).map(output => ({
        kind: output.kind, assetId: toId(output.assetId), asset: asset(output.assetId),
      })) : [],
    };
  });
  return {
    id: toId(task), taskType: task.taskType, revision: task.revision,
    salesChannelCode: task.salesChannelCode || null,
    title: task.title, brief: task.brief, status: task.status, priority: task.priority,
    difficulty: task.difficulty || 'NORMAL',
    createdAt: task.createdAt, updatedAt: task.updatedAt, dueAt: task.dueAt || null, submittedAt: task.submittedAt || null,
    ownerTeamId: toId(task.ownerTeamId), ownerTeamName: teams[toId(task.ownerTeamId)]?.name || null,
    designTeamId: toId(task.designTeamId), designTeamName: teams[toId(task.designTeamId)]?.name || null,
    productTypeGroupId: toId(task.productTypeGroupId), productTypeName: task.productTypeName || null,
    requestedByAccountId, requestedBy: toProfileDto(profiles[requestedByAccountId], requestedByAccountId),
    assignedDesignerId, assignedDesigner: toProfileDto(profiles[assignedDesignerId], assignedDesignerId),
    shopId: null, listingId: null, referenceLink: task.referenceLink || null, thumbnailAsset: asset(references[0]),
    requestedOutputs: task.requestedOutputs || [], latestSubmission: submissions.at(-1) || null,
    approvedAssetId: toId(task.approvedAssetId), rejectReason: task.rejectReason || null,
    cancelReason: task.cancelReason || null, allowedActions,
    ...(detail && {
      submissions, referenceAssetIds: references, referenceAssets: references.map(asset).filter(Boolean),
      history: (task.history || []).map(entry => ({
        action: entry.action, actorId: toId(entry.actorId), at: entry.at, reason: entry.reason || null,
        revision: entry.revision, assignedDesignerId: toId(entry.assignedDesignerId),
      })),
    }),
  };
}

function toDesignTaskDto(task, {
  actionsFor,
  assetsById = {},
  detail = false,
  table = false,
  workbench = false,
  viewerId = null,
  profilesByAccountId = {},
  profilesByEmployeeCode = {},
  shopsById = {},
  listingsById = {},
  orderContextByListingId = {},
  scoresBySubmissionId = {},
  includeScores = false,
  scaleFileSummariesByChannel = {},
} = {}) {
  if (!task) return null;
  const assignedDesignerId = toId(task.assignedDesignerId);
  const requestedByAccountId = toId(task.requestedByAccountId);
  const shopId = toId(task.shopId);
  const thumbnailAssetId = toId((task.referenceAssetIds || [])[0]);
  const submissions = buildSubmissions(task);
  const latestSubmission = latestByVersion(submissions, (submission) => submission.status !== 'REMOVED');
  const approvedSubmission = latestByVersion(submissions, (submission) => submission.status === 'APPROVED');
  const latestSubmittedAssetIds = latestSubmission?.assetIds || task.submittedAssetIds || [];
  const latestSubmittedAssetId = toId(latestSubmittedAssetIds[Math.max(latestSubmittedAssetIds.length - 1, 0)]);
  const shop = toShopRef(shopsById[shopId], shopId);
  const listingId = toId(task.targetListingId || task.listingId);
  const orderContext = orderContextByListingId[listingId] || {};
  const listing = toSnapshot(task.listingSnapshot);

  const matchedListing = listingsById[listingId];
  const productImageUrl = matchedListing?.productImageUrl || listing?.productImageUrl || orderContext.productImageUrl || null;
  const productImageFallbackUrl = [matchedListing?.imageSync?.sourceUrl, listing?.productImageUrl, orderContext.productImageUrl]
    .find((url) => url && url !== productImageUrl);
  const sku = listing?.sku || task.listingSnapshot?.sku || matchedListing?.sku;
  const match = String(sku || '').trim().match(/^(J\d{3,})(?:[-_]|$)/i);
  const employeeCode = match ? match[1].toUpperCase() : null;
  const requester = requestedByAccountId ? profilesByAccountId[requestedByAccountId] : null;
  const sellerFromCode = employeeCode ? profilesByEmployeeCode[employeeCode] : null;
  const sellerProfile = sellerFromCode || (!employeeCode ? requester : null);

  const sellerDto = sellerProfile ? {
    id: sellerProfile.accountId || sellerProfile.id || null,
    fullName: sellerProfile.fullName || null,
    name: sellerProfile.fullName || null,
    employeeCode: sellerProfile.employeeCode || employeeCode || null,
    avatarUrl: sellerProfile.avatarUrl || null,
  } : (employeeCode ? {
    id: null,
    fullName: employeeCode,
    name: employeeCode,
    employeeCode,
    avatarUrl: null,
  } : (requester ? {
    id: requester.accountId || requester.id || null,
    fullName: requester.fullName || null,
    name: requester.fullName || null,
    employeeCode: requester.employeeCode || null,
    avatarUrl: requester.avatarUrl || null,
  } : shop));

  const dto = {
    id: toId(task._id || task.id),
    taskType: task.taskType,
    allowedActions: actionsFor?.(task) || [],
    cancelReason: task.cancelReason || null,
    status: task.status,
    priority: task.priority || designTaskPriorities.NORMAL,
    listing: listing ? {
      ...listing,
      sku: listing.sku || matchedListing?.sku || null,
      title: listing.title || matchedListing?.title || null,
      asin: listing.asin || matchedListing?.asin || null,
      etsyListingId: listing.etsyListingId || matchedListing?.etsyListingId || null,
      productImageUrl,
      ...(productImageFallbackUrl ? { productImageFallbackUrl } : {}),
      seller: sellerDto ? {
        name: sellerDto.fullName || sellerDto.name || null,
        employeeCode: sellerDto.employeeCode || null,
        avatarUrl: sellerDto.avatarUrl || null,
      } : null,
    } : null,
    internalTemplate: toSnapshot(task.internalTemplateSnapshot),
    brief: task.brief || null,
    expectedOutputs: task.expectedOutputs || [],
    referenceAssetCount: (task.referenceAssetIds || []).length,
    targetListingId: listingId,
    listingVariantId: toId(task.listingVariantId),
    targetScope: task.listingVariantId ? 'LISTING_VARIANT' : 'LISTING',
    requestedByAccountId,
    requestedBy: requester ? {
      id: requester.accountId || requester.id,
      fullName: requester.fullName || null,
      employeeCode: requester.employeeCode || null,
      avatarUrl: requester.avatarUrl || null,
    } : null,
    orderContext: task.orderId ? {
      orderId: toId(task.orderId),
      orderItemId: toId(task.orderItemId),
      requestedByAccountId,
      requestNote: task.requestNote || null,
    } : null,
    sourceListingId: toId(task.sourceListingId),
    sourceInternalTemplateId: toId(task.sourceInternalTemplateId),
    assignedDesignerId,
    assignedDesigner: toProfileDto(profilesByAccountId[assignedDesignerId], assignedDesignerId),
    shop,
    seller: sellerDto,
    externalOrderId: orderContext.externalOrderId || null,
    blockedOrderCount: orderContext.blockedOrderCount || 0,
    asinType: matchedListing?.designType || 'NORMAL',
    thumbnailAsset: toAssetDto(assetsById[thumbnailAssetId]),
    submittedAssetCount: (task.submittedAssetIds || []).length,
    submissionCount: submissions.filter((submission) => submission.status !== 'REMOVED').length,
    latestSubmission: latestSubmission
      ? toSubmissionDto(latestSubmission, assetsById, scoresBySubmissionId, includeScores)
      : null,
    latestSubmittedAsset: toAssetDto(assetsById[latestSubmittedAssetId]),
    approvedAssetId: toId(task.approvedAssetId),
    hasActivePsdTask: task.taskType === designTaskTypes.PSD_TEMPLATE
      && activeDesignTaskStatuses.includes(task.status),
    note: task.note || null,
    ...(!table || detail ? { history: buildHistory(task, submissions) } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };

  if (detail) {
    dto.listingId = toId(task.listingId);
    dto.shopId = toId(task.shopId);
    dto.productTypeGroupId = toId(task.productTypeGroupId);
    dto.internalTemplateId = toId(task.internalTemplateId);
    dto.referenceAssetIds = (task.referenceAssetIds || []).map(toId);
    dto.submittedAssetIds = (task.submittedAssetIds || []).map(toId);
    dto.rejectReason = task.rejectReason || null;
    dto.submittedBy = toId(task.submittedBy);
    dto.submittedAt = task.submittedAt || null;
    dto.approvedBy = toId(task.approvedBy);
    dto.approvedAt = task.approvedAt || null;
    dto.rejectedBy = toId(task.rejectedBy);
    dto.rejectedAt = task.rejectedAt || null;
    dto.cancelledBy = toId(task.cancelledBy);
    dto.cancelledAt = task.cancelledAt || null;
    dto.submissions = submissions.map((submission) => (
      toSubmissionDto(submission, assetsById, scoresBySubmissionId, includeScores)
    ));
    dto.approvedSubmission = approvedSubmission
      ? toSubmissionDto(approvedSubmission, assetsById, scoresBySubmissionId, includeScores)
      : null;
  }

  const identifier = listing?.salesChannelCode === 'ETSY' ? listing.etsyListingId : listing?.asin;
  const scaleFileSummary = scaleFileSummariesByChannel[listing?.salesChannelCode]?.[identifier];
  if (task.taskType === 'PSD_TEMPLATE' && scaleFileSummary) dto.scaleFileSummary = scaleFileSummary;
  if (workbench) {
    return {
      allowedActions: dto.allowedActions, expectedOutputs: dto.expectedOutputs,
      id: dto.id, taskType: dto.taskType, status: dto.status, priority: dto.priority,
      createdAt: dto.createdAt, brief: dto.brief, listing: dto.listing, shop: dto.shop,
      assignedDesignerId, assignedDesigner: dto.assignedDesigner, requestedBy: dto.requestedBy,
      seller: sellerDto, asinType: dto.asinType, thumbnailAsset: dto.thumbnailAsset,
      approvedAssetId: dto.approvedAssetId, scaleFileSummary: dto.scaleFileSummary,
      latestSubmission: dto.latestSubmission && {
        submittedByMe: Boolean(viewerId) && dto.latestSubmission.submittedBy === String(viewerId),
        note: dto.latestSubmission.note,
        approvedAsSet: dto.latestSubmission.approvedAsSet,
        approvedAssetId: dto.latestSubmission.approvedAssetId,
        assets: dto.latestSubmission.assets,
      },
    };
  }
  return dto;
}

function toPaginatedResponse(result = {}) {
  return {
    ...(result.batchMatched && { batchMatched: result.batchMatched }),
    items: (result.items || []).map((task) => toDesignTaskDto(task, result.dtoOptions || {})),
    pagination: {
      total: result.total,
      page: result.page,
      limit: result.limit,
    },
  };
}

function toAsinSummaryDto(group, counts = {}) {
  const totalFileCount = counts.totalFileCount || 0;
  const scaledFileCount = counts.scaledFileCount || 0;
  return { asin: group._id, taskCount: group.taskCount,
    productionTaskCount: counts.productionTaskCount || 0,
    totalFileCount, scaledFileCount, pendingFileCount: totalFileCount - scaledFileCount };
}

module.exports = {
  toAsinSummaryDto,
  toIdeaDto,
  toDesignTaskDto,
  toId,
  toPaginatedResponse,
};
