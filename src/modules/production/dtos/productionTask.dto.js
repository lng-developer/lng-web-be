const { deriveOrderItemWorkflow } = require('../../order/public');

function toId(value) {
  return value === undefined || value === null ? null : String(value._id || value.id || value);
}

function toAssetDownloadUrl(assetId) {
  const id = toId(assetId);
  return id ? `/api/media/assets/${id}/download` : null;
}

function outputStatus(check = {}) {
  if (check.outputAssetId) return 'UPLOADED';
  return check.required ? 'MISSING' : 'NOT_REQUIRED';
}

function toFileCheckDto(check = {}) {
  const inputAssetId = toId(check.inputAssetId);
  const outputAssetId = toId(check.outputAssetId);
  return {
    id: toId(check._id || check.id),
    slotKey: check.slotKey,
    slotLabel: check.slotLabel || null,
    required: Boolean(check.required),
    sourceType: check.sourceType,
    inputAssetId,
    inputAssetDownloadUrl: toAssetDownloadUrl(inputAssetId),
    inputSourceLabel: check.inputSourceLabel || null,
    inputSlotKey: check.inputSlotKey || null,
    inputImageName: check.inputImageName || null,
    outputAssetId,
    outputWorkerId: toId(check.outputWorkerId),
    outputAssetDownloadUrl: toAssetDownloadUrl(outputAssetId),
    outputStatus: outputStatus(check),
    scaleStatus: check.scaleStatus,
    qcStatus: check.qcStatus,
    blockers: check.blockers || [],
    note: check.note || null,
  };
}

function toQcFileCheckDto(check = {}) {
  const inputAssetId = toId(check.inputAssetId);
  const outputAssetId = toId(check.outputAssetId);
  const outputRequired = check.scaleStatus !== 'NOT_REQUIRED' && check.required !== false;
  return {
    id: toId(check._id || check.id),
    slotKey: check.slotKey,
    slotLabel: check.slotLabel || null,
    sourceType: check.sourceType,
    inputAssetId,
    inputAssetDownloadUrl: toAssetDownloadUrl(inputAssetId),
    outputAssetId,
    outputWorkerId: toId(check.outputWorkerId),
    outputAssetDownloadUrl: toAssetDownloadUrl(outputAssetId),
    outputRequired,
    outputStatus: outputRequired ? outputStatus(check) : 'NOT_REQUIRED',
    scaleStatus: check.scaleStatus,
    qcStatus: check.qcStatus,
    note: check.note || null,
  };
}

function toTemplateRefDto(template) {
  if (!template) return null;
  if (typeof template !== 'object') return { id: toId(template) };
  return {
    id: toId(template),
    code: template.code || null,
    name: template.name || null,
    productTypeGroupId: toId(template.productTypeGroupId),
    status: template.status || null,
  };
}

function toOrderItemDto(snapshot, task) {
  if (!snapshot && !task) return null;
  const salesChannelCode = snapshot?.salesChannelCode || task?.salesChannelCode || null;
  const etsyListingId = snapshot?.etsyListingId
    || task?.listingSnapshot?.etsyListingId
    || task?.orderItemSnapshot?.externalListingId
    || snapshot?.externalListingId
    || null;
  return {
    externalOrderId: snapshot?.externalOrderId || null,
    externalItemId: snapshot?.externalItemId || null,
    externalAccountId: snapshot?.externalAccountId || null,
    salesChannelCode,
    marketplaceCode: snapshot?.marketplaceCode || null,
    asin: snapshot?.asin || null,
    etsyListingId,
    externalListingId: snapshot?.externalListingId || etsyListingId,
    variantRaw: snapshot?.variantRaw || null,
    sku: snapshot?.sku || null,
    title: snapshot?.title || null,
    status: snapshot?.status || null,
  };
}

function toOrderItemSummaryDto(snapshot, task) {
  if (!snapshot && !task) return null;
  const salesChannelCode = snapshot?.salesChannelCode || task?.salesChannelCode || null;
  const etsyListingId = snapshot?.etsyListingId
    || task?.listingSnapshot?.etsyListingId
    || task?.orderItemSnapshot?.externalListingId
    || snapshot?.externalListingId
    || null;
  return {
    externalOrderId: snapshot?.externalOrderId || null,
    externalItemId: snapshot?.externalItemId || null,
    salesChannelCode,
    asin: snapshot?.asin || null,
    etsyListingId,
    externalListingId: snapshot?.externalListingId || etsyListingId,
    variantRaw: snapshot?.variantRaw || null,
    sku: snapshot?.sku || null,
    title: snapshot?.title || null,
    status: snapshot?.status || null,
  };
}

function toOrderDto(snapshot) {
  if (!snapshot) return null;
  return {
    id: toId(snapshot.id || snapshot._id),
    status: snapshot.status || null,
    assignedStaffId: toId(snapshot.assignedStaffId),
    externalAccountId: snapshot.externalAccountId || null,
  };
}

function toListingDto(snapshot) {
  if (!snapshot) return null;
  const previewAssetId = toId(snapshot.previewAssetId);
  return {
    id: toId(snapshot),
    shopId: toId(snapshot.shopId),
    salesChannelCode: snapshot.salesChannelCode || null,
    marketplaceCode: snapshot.marketplaceCode || null,
    sku: snapshot.sku || null,
    asin: snapshot.asin || null,
    etsyListingId: snapshot.etsyListingId || null,
    title: snapshot.title || null,
    printMethod: snapshot.printMethod || null,
    productTypeGroupId: toId(snapshot.productTypeGroupId),
    internalTemplate: toTemplateRefDto(snapshot.internalTemplateId),
    psdTemplateAssetId: toId(snapshot.psdTemplateAssetId),
    previewAssetId,
    previewAssetDownloadUrl: toAssetDownloadUrl(previewAssetId),
    scaleDifficulty: snapshot.scaleDifficulty || null,
    costCenterStatus: snapshot.costCenterStatus || null,
    psdStatus: snapshot.psdStatus || null,
    status: snapshot.status || null,
    qcStatus: snapshot.qcStatus || null,
  };
}

function toScaleListingDto(snapshot) {
  if (!snapshot) return null;
  const previewAssetId = toId(snapshot.previewAssetId);
  return {
    id: toId(snapshot),
    salesChannelCode: snapshot.salesChannelCode || null,
    sku: snapshot.sku || null,
    asin: snapshot.asin || null,
    etsyListingId: snapshot.etsyListingId || null,
    title: snapshot.title || null,
    previewAssetId,
    previewAssetDownloadUrl: toAssetDownloadUrl(previewAssetId),
    scaleDifficulty: snapshot.scaleDifficulty || null,
    psdStatus: snapshot.psdStatus || null,
    costCenterStatus: snapshot.costCenterStatus || null,
  };
}

function toInternalTemplateDto(snapshot) {
  if (!snapshot) return null;
  return {
    id: toId(snapshot),
    code: snapshot.code || null,
    name: snapshot.name || null,
    productTypeGroupId: toId(snapshot.productTypeGroupId),
    artworkSlots: snapshot.artworkSlots || [],
    designAssets: snapshot.designAssets || [],
    requiredFields: snapshot.requiredFields || [],
    status: snapshot.status || null,
  };
}

function toCustomizationAssetDto(asset = {}) {
  const assetId = toId(asset.assetId || asset.id || asset._id);
  return {
    assetId,
    assetDownloadUrl: toAssetDownloadUrl(assetId),
    filename: asset.filename || asset.originalFilename || null,
    mimeType: asset.mimeType || null,
    size: asset.size || null,
  };
}

function toCustomizationDto(snapshot) {
  if (!snapshot) return null;
  return {
    payloadId: toId(snapshot.payloadId),
    status: snapshot.status || null,
    needsReview: Boolean(snapshot.needsReview),
    customerInputs: snapshot.customerInputs || null,
    imageAssets: (snapshot.imageAssets || []).map(toCustomizationAssetDto),
    failedImages: snapshot.failedImages || [],
  };
}

function toQcCustomizationDto(snapshot) {
  if (!snapshot) return null;
  const customerInputs = snapshot.customerInputs;
  return {
    customerInputs: customerInputs
      ? {
        texts: customerInputs.texts || [],
        options: customerInputs.options || [],
        images: customerInputs.images || [],
      }
      : null,
    imageAssets: (snapshot.imageAssets || []).map((asset) => ({
      assetDownloadUrl: toAssetDownloadUrl(asset.assetId || asset.id || asset._id),
    })),
  };
}

function toVendorProductDto(snapshot) {
  if (!snapshot) return null;
  return {
    id: toId(snapshot),
    code: snapshot.code || null,
    name: snapshot.name || null,
    vendor: snapshot.vendor || null,
  };
}

function toVendorCostCenterDto(snapshot) {
  if (!snapshot) return null;
  return {
    id: toId(snapshot),
    code: snapshot.code || null,
    name: snapshot.name || null,
    standardSize: snapshot.standardSize || null,
    standardColor: snapshot.standardColor || null,
    facilityName: snapshot.facilityName || null,
    printMethod: snapshot.printMethod || null,
    baseCostAmount: snapshot.baseCostAmount ?? null,
    currency: snapshot.currency || null,
  };
}

function toVendorSubmissionDto(submission) {
  if (!submission) return null;
  return {
    id: toId(submission),
    status: submission.status || null,
    submittedAt: submission.submittedAt || null,
    failedAt: submission.failedAt || null,
    failureReason: submission.failureReason || null,
    updatedAt: submission.updatedAt,
  };
}

function missingRequirement(code, message) {
  return { code, message };
}

function toAssetUseDto(check = {}) {
  const inputAssetId = toId(check.inputAssetId);
  const outputAssetId = toId(check.outputAssetId);
  return {
    fileCheckId: toId(check._id || check.id),
    slotKey: check.slotKey,
    slotLabel: check.slotLabel || null,
    sourceType: check.sourceType,
    inputAssetId,
    inputAssetDownloadUrl: toAssetDownloadUrl(inputAssetId),
    inputSourceLabel: check.inputSourceLabel || null,
    inputSlotKey: check.inputSlotKey || null,
    inputImageName: check.inputImageName || null,
    outputAssetId,
    outputAssetDownloadUrl: toAssetDownloadUrl(outputAssetId),
    outputStatus: outputStatus(check),
    scaleStatus: check.scaleStatus,
    qcStatus: check.qcStatus,
    blockers: check.blockers || [],
  };
}

function toPsdTemplateUseDto(task = {}, listing = null, fileChecks = []) {
  const psdCheck = fileChecks.find((check) => check.sourceType === 'PSD_TEMPLATE' || check.slotKey === 'PSD_TEMPLATE');
  const assetId = toId(psdCheck ? psdCheck.inputAssetId : listing?.psdTemplateAssetId);
  return {
    assetId,
    assetDownloadUrl: toAssetDownloadUrl(assetId),
    fileCheckId: toId(psdCheck?._id || psdCheck?.id),
    status: task.blockers?.includes('PSD_MISSING') ? 'MISSING'
      : (assetId ? 'READY' : (psdCheck?.required === false ? 'NOT_REQUIRED' : 'MISSING')),
  };
}

function toScaleContextDto(task = {}) {
  const blockers = task.blockers || [];
  const rawListing = toListingDto(task.listingSnapshot);
  const listing = toScaleListingDto(task.listingSnapshot);
  if (listing && !listing.etsyListingId) {
    listing.etsyListingId = task.orderItemSnapshot?.etsyListingId || task.orderItemSnapshot?.externalListingId || null;
  }
  const internalTemplate = toInternalTemplateDto(task.templateSnapshot);
  const customization = toCustomizationDto(task.customizationSnapshot);
  const vendorProduct = toVendorProductDto(task.vendorProductSnapshot);
  const vendorCostCenter = toVendorCostCenterDto(task.vendorCostCenterSnapshot);
  const fileChecks = task.fileChecks || [];
  const scaleSlots = fileChecks
    .filter((check) => check.sourceType === 'CUSTOMER_IMAGE')
    .map(toAssetUseDto);
  const requirements = [];
  const warnings = [];
  const hasManualOutput = !internalTemplate && scaleSlots.some((slot) => slot.outputAssetId);

  if (blockers.includes('MAPPING_NOT_READY') || !vendorProduct || !vendorCostCenter) {
    requirements.push(missingRequirement('VENDOR_MAPPING', 'Vendor product or cost center is missing.'));
  }
  if ((blockers.includes('TEMPLATE_NOT_FOUND') || !internalTemplate) && !hasManualOutput) {
    requirements.push(missingRequirement('INTERNAL_TEMPLATE', 'Internal template is missing.'));
  } else if (!internalTemplate && hasManualOutput) {
    warnings.push(missingRequirement(
      'INTERNAL_TEMPLATE_MISSING_MANUAL_MODE',
      'Internal template is missing; manual output is being used for QC.',
    ));
  }
  if (blockers.includes('PSD_MISSING')) {
    requirements.push(missingRequirement('PSD_TEMPLATE', 'PSD template asset is missing.'));
  }
  if (blockers.includes('CUSTOMER_IMAGE_MISSING')) {
    requirements.push(missingRequirement('CUSTOMER_IMAGE', 'Customer image asset is missing.'));
  }

  const canScale = requirements.length === 0
    && scaleSlots.some((slot) => slot.inputAssetId && !slot.outputAssetId);
  const hasOutput = scaleSlots.some((slot) => slot.outputAssetId);
  const status = requirements.length > 0
    ? 'BLOCKED'
    : (hasManualOutput ? 'READY_FOR_QC_MANUAL' : (canScale ? 'READY_TO_SCALE' : ((task.scaleStatus === 'SCALED' || hasOutput) ? 'OUTPUT_UPLOADED' : 'NO_SCALE_REQUIRED')));

  return {
    status,
    canScale,
    missingRequirements: requirements,
    warnings,
    use: {
      listing,
      template: internalTemplate,
      psdTemplate: toPsdTemplateUseDto(task, rawListing, fileChecks),
      scaleSlots,
    },
  };
}

function toWorkflowDto(task = {}) {
  return deriveOrderItemWorkflow({
    item: task.orderItemSnapshot,
    order: task.orderSnapshot,
    customization: task.customizationSnapshot,
    mapping: {
      status: task.vendorProductSnapshot && task.vendorCostCenterSnapshot ? 'READY' : null,
      vendorProduct: task.vendorProductSnapshot,
      vendorCostCenter: task.vendorCostCenterSnapshot,
    },
    listing: task.listingSnapshot,
    production: task,
  });
}

function designAssignmentStatus(task = {}) {
  if (['QC_PENDING', 'QC_REJECTED', 'READY_TO_SEND_VENDOR', 'SENT_TO_VENDOR'].includes(task.status)) {
    return 'OUTPUT_UPLOADED';
  }
  return task.assignedDesignUserId ? 'ASSIGNED' : 'UNASSIGNED';
}

function toUserSummaryDto(profile, fallbackId) {
  const id = toId(profile?.accountId || fallbackId);
  if (!id) return null;
  return {
    id,
    fullName: profile?.fullName || null,
    employeeCode: profile?.employeeCode || null,
  };
}

function parseEmployeeCodeFromSku(sku) {
  const [employeeCode] = String(sku || '').trim().split('-');
  return employeeCode || null;
}

function toSellerDto(task = {}) {
  const employeeCode = parseEmployeeCodeFromSku(task.orderItemSnapshot?.sku);
  if (!employeeCode) return null;
  return {
    employeeCode,
    name: task.sellerUser?.fullName || null,
    avatarUrl: task.sellerUser?.avatarUrl || null,
  };
}

function toShopDto(task = {}) {
  const id = toId(task.shop?._id || task.shop?.id || task.shopId);
  if (!id) return null;
  return {
    id,
    name: task.shop?.name || null,
  };
}

function orderStatus(task = {}) {
  return task.orderSnapshot?.status || task.orderItemSnapshot?.orderStatus || null;
}

function shippingType(task = {}) {
  return task.orderSnapshot?.shippingService?.level
    || task.orderSnapshot?.shippingService?.name
    || null;
}

function fulfillName(task = {}, auth) {
  if (auth?.actionRbac && !require('../../auth/public').canAction(auth, 'ORDERS:READ_PII',
    { scopeType: 'shop', scopeId: toId(task.shopId) })) return null;
  return task.orderSnapshot?.shippingAddress?.name
    || task.orderSnapshot?.buyer?.name
    || null;
}

function mainListingImageUrl(task = {}) {
  return task.listingSnapshot?.productImageUrl
    || task.orderItemSnapshot?.productImageUrl
    || null;
}

function commonTaskFields(task = {}, auth) {
  const salesChannelCode = task.orderItemSnapshot?.salesChannelCode || task.salesChannelCode || null;
  const marketplaceCode = task.orderItemSnapshot?.marketplaceCode || task.marketplaceCode || null;
  const ownerId = toId(task.orderSnapshot?.assignedStaffId || task.orderOwnerUser?.accountId);
  const shop = toShopDto(task);
  const mainListingImage = mainListingImageUrl(task);
  const amazonCustomizationPreviewUrl = task.customizationSnapshot?.listingPreviewImageUrl || null;
  return {
    shopId: toId(task.shopId),
    shopName: shop?.name || null,
    designType: task.designType || null,
    designTypeSource: task.designTypeSource || null,
    shop,
    salesChannelCode,
    marketplaceCode,
    orderDate: task.orderSnapshot?.orderedAt || task.createdAt || null,
    shipByDate: task.orderSnapshot?.shipByDate || null,
    shippingType: shippingType(task),
    fulfillName: fulfillName(task, auth),
    mainListingImageUrl: mainListingImage,
    amazonCustomizationPreviewUrl,
    productImageUrl: mainListingImage || amazonCustomizationPreviewUrl || task.listingSnapshot?.previewAssetPreviewUrl || null,
    orderStatus: orderStatus(task),
    orderOwnerId: ownerId,
    orderOwner: toUserSummaryDto(task.orderOwnerUser, ownerId),
    seller: toSellerDto(task),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

function assignmentUserFields(task = {}) {
  const assignedDesigner = toUserSummaryDto(task.scaleByUser, task.assignedDesignUserId);
  const qcUser = toUserSummaryDto(task.qcByUser, task.qcBy);
  const csAssignee = toUserSummaryDto(task.csAssigneeUser, task.csAssigneeId);
  return {
    ...(assignedDesigner ? { assignedDesigner } : {}),
    ...(qcUser ? { qcUser } : {}),
    ...(csAssignee ? { csAssignee } : {}),
  };
}

function csWorkflowFields(task = {}) {
  return {
    csAssigneeId: toId(task.csAssigneeId),
    csAssignedBy: toId(task.csAssignedBy),
    csAssignedAt: task.csAssignedAt || null,
    csStatus: task.csStatus || 'UNASSIGNED',
    csNote: task.csNote || null,
  };
}

function visibleTask(task, auth) {
  if (!task.customizationSnapshot || !auth?.actionRbac || require('../../auth/public').canAction(auth,
    'CUSTOMIZATIONS:READ', { scopeType: 'shop', scopeId: toId(task.shopId) })) return task;
  return { ...task, customizationSnapshot: null };
}

function toProductionTaskDto(task, auth) {
  if (!task) return null;
  task = visibleTask(task, auth);
  return {
    id: toId(task),
    orderId: toId(task.orderId),
    shopId: toId(task.shopId),
    orderItemId: toId(task.orderItemId),
    fulfillmentPlanId: toId(task.fulfillmentPlanId),
    listingVariantId: toId(task.listingVariantId),
    orderItem: toOrderItemDto(task.orderItemSnapshot, task),
    order: toOrderDto(task.orderSnapshot),
    listing: toListingDto(task.listingSnapshot),
    internalTemplate: toInternalTemplateDto(task.templateSnapshot),
    customization: toCustomizationDto(task.customizationSnapshot),
    vendorProduct: toVendorProductDto(task.vendorProductSnapshot),
    vendorCostCenter: toVendorCostCenterDto(task.vendorCostCenterSnapshot),
    fulfillQty: task.fulfillQty,
    status: task.status,
    scaleStatus: task.scaleStatus,
    qcStatus: task.qcStatus,
    blockers: task.blockers || [],
    workflow: toWorkflowDto(task),
    fileChecks: (task.fileChecks || []).map(toFileCheckDto),
    scaleContext: toScaleContextDto(task),
    assignedDesignUserId: toId(task.assignedDesignUserId),
    assignedAt: task.assignedAt || null,
    designNote: task.designNote || null,
    designAssignmentStatus: designAssignmentStatus(task),
    ...csWorkflowFields(task),
    qcBy: toId(task.qcBy),
    ...assignmentUserFields(task),
    qcAt: task.qcAt || null,
    readyAt: task.readyAt || null,
    sentToVendorAt: task.sentToVendorAt || null,
    vendorSubmissionId: toId(task.vendorSubmissionId),
    vendorSubmission: toVendorSubmissionDto(task.vendorSubmission),
    ...commonTaskFields(task, auth),
  };
}

function toProductionTaskTableDto(task, isQcView) {
  return {
    detailProjection: isQcView ? 'qc-summary' : 'summary',
    id: toId(task),
    status: task.status,
    qcStatus: task.qcStatus,
    ...(!isQcView && {
      designType: task.designType || null,
      scaleContext: { use: { listing: { scaleDifficulty: task.listingSnapshot?.scaleDifficulty || null } } },
    }),
    shopId: toId(task.shopId),
    shop: toShopDto(task),
    seller: toSellerDto(task),
    assignedDesignUserId: toId(task.assignedDesignUserId),
    ...assignmentUserFields(task),
    orderItem: {
      externalOrderId: task.orderItemSnapshot?.externalOrderId || null,
      salesChannelCode: task.orderItemSnapshot?.salesChannelCode || null,
    },
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    orderDate: task.orderSnapshot?.orderedAt || task.createdAt || null,
    shipByDate: task.orderSnapshot?.shipByDate || null,
  };
}

function toProductionTaskSummaryDto(task, auth) {
  if (!task) return null;
  task = visibleTask(task, auth);
  return {
    id: toId(task),
    orderItemId: toId(task.orderItemId),
    fulfillmentPlanId: toId(task.fulfillmentPlanId),
    listingVariantId: toId(task.listingVariantId),
    orderItem: toOrderItemSummaryDto(task.orderItemSnapshot, task),
    customization: toCustomizationDto(task.customizationSnapshot),
    vendorProduct: toVendorProductDto(task.vendorProductSnapshot),
    vendorCostCenter: toVendorCostCenterDto(task.vendorCostCenterSnapshot),
    productionStatus: task.status,
    scaleStatus: task.scaleStatus,
    qcStatus: task.qcStatus,
    blockers: task.blockers || [],
    workflow: toWorkflowDto(task),
    fulfillQty: task.fulfillQty,
    scaleContext: toScaleContextDto(task),
    scaledOutputs: (task.fileChecks || []).filter((check) => check.outputAssetId).map(toFileCheckDto),
    qcPreviewFileChecks: (task.fileChecks || []).map(toFileCheckDto),
    assignedDesignUserId: toId(task.assignedDesignUserId),
    qcBy: toId(task.qcBy),
    ...assignmentUserFields(task),
    assignedAt: task.assignedAt || null,
    designNote: task.designNote || null,
    designAssignmentStatus: designAssignmentStatus(task),
    ...csWorkflowFields(task),
    readyAt: task.readyAt || null,
    sentToVendorAt: task.sentToVendorAt || null,
    vendorSubmission: toVendorSubmissionDto(task.vendorSubmission),
    ...commonTaskFields(task, auth),
  };
}

function toQcTaskSummaryDto(task, auth) {
  if (!task) return null;
  task = visibleTask(task, auth);
  const shop = toShopDto(task);
  const assignedDesigner = toUserSummaryDto(task.scaleByUser, task.assignedDesignUserId);
  return {
    id: toId(task),
    orderItemId: toId(task.orderItemId),
    orderItem: toOrderItemSummaryDto(task.orderItemSnapshot, task),
    customization: toQcCustomizationDto(task.customizationSnapshot),
    vendorProduct: toVendorProductDto(task.vendorProductSnapshot),
    vendorCostCenter: toVendorCostCenterDto(task.vendorCostCenterSnapshot),
    productionStatus: task.status,
    scaleStatus: task.scaleStatus,
    qcStatus: task.qcStatus,
    blockers: task.blockers || [],
    fulfillQty: task.fulfillQty,
    qcPreviewFileChecks: (task.fileChecks || []).map(toQcFileCheckDto),
    assignedDesignUserId: toId(task.assignedDesignUserId),
    csAssigneeId: toId(task.csAssigneeId),
    ...(assignedDesigner ? { assignedDesigner } : {}),
    designNote: task.designNote || null,
    csNote: task.csNote || null,
    shopId: toId(task.shopId),
    shopName: shop?.name || null,
    orderDate: task.orderSnapshot?.orderedAt || task.createdAt || null,
    shipByDate: task.orderSnapshot?.shipByDate || null,
    shippingType: shippingType(task),
    fulfillName: fulfillName(task, auth),
    productImageUrl: task.orderItemSnapshot?.productImageUrl
      || task.customizationSnapshot?.listingPreviewImageUrl
      || task.listingSnapshot?.productImageUrl
      || task.listingSnapshot?.previewAssetPreviewUrl
      || null,
    orderStatus: orderStatus(task),
    seller: toSellerDto(task),
    createdAt: task.createdAt,
  };
}

module.exports = {
  designAssignmentStatus,
  toFileCheckDto,
  toId,
  toQcTaskSummaryDto,
  toProductionTaskDto,
  toProductionTaskSummaryDto,
  toProductionTaskTableDto,
};
