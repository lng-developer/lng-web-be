const {
  toFileCheckDto,
  toProductionTaskDto,
  toQcTaskSummaryDto,
  toProductionTaskSummaryDto,
} = require('../../../src/modules/production/dtos/productionTask.dto');

describe('productionTask.dto', () => {
  test.each([toProductionTaskDto, toProductionTaskSummaryDto, toQcTaskSummaryDto])('exposes the selected cost center facility without leaking metadata (%#)', (toDto) => {
    const dto = toDto({ vendorCostCenterSnapshot: { id: 'center', facilityName: 'Aspen', metadata: { secret: 'hidden' } } });
    expect(dto.vendorCostCenter.facilityName).toBe('Aspen');
    expect(dto.vendorCostCenter).not.toHaveProperty('metadata');
    expect(toDto({ vendorCostCenterSnapshot: { id: 'other' } }).vendorCostCenter.facilityName).toBeNull();
  });

  test('exposes Etsy variant selections separately from customization', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      orderItemSnapshot: {
        salesChannelCode: 'ETSY',
        variantRaw: 'Choose Your Size: 4 INCHES, Choose Design: Santa Gifts',
      },
    });

    expect(dto.orderItem).toMatchObject({
      variantRaw: 'Choose Your Size: 4 INCHES, Choose Design: Santa Gifts',
    });
  });

  test('does not replace a missing task source with a different listing source', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      listingSnapshot: { psdTemplateAssetId: '660000000000000000000901' },
      fileChecks: [{ sourceType: 'PSD_TEMPLATE', required: true, inputAssetId: null }],
    });
    expect(dto.scaleContext.use.psdTemplate).toMatchObject({
      assetId: null, assetDownloadUrl: null, status: 'MISSING',
    });
  });
  test('adds media download URLs for file check assets', () => {
    const dto = toFileCheckDto({
      _id: '660000000000000000100003',
      slotKey: 'PSD_TEMPLATE',
      sourceType: 'PSD_TEMPLATE',
      inputAssetId: '660000000000000000000901',
      outputAssetId: '660000000000000000000902',
      outputWorkerId: '660000000000000000000903',
      scaleStatus: 'NEED_SCALE',
      qcStatus: 'NOT_READY',
    });

    expect(dto).toMatchObject({
      inputAssetId: '660000000000000000000901',
      inputAssetDownloadUrl: '/api/media/assets/660000000000000000000901/download',
      outputAssetId: '660000000000000000000902',
      outputAssetDownloadUrl: '/api/media/assets/660000000000000000000902/download',
      outputWorkerId: '660000000000000000000903',
      outputStatus: 'UPLOADED',
    });
  });

  test('summary task exposes PSD_TEMPLATE download URL through scaleContext', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      orderItemId: '660000000000000000000401',
      fileChecks: [{
        slotKey: 'PSD_TEMPLATE',
        sourceType: 'PSD_TEMPLATE',
        inputAssetId: '660000000000000000000901',
      }],
    });

    expect(dto).not.toHaveProperty('fileChecks');
    expect(dto.scaleContext.use.psdTemplate).toMatchObject({
      assetId: '660000000000000000000901',
      assetDownloadUrl: '/api/media/assets/660000000000000000000901/download',
    });
  });

  test('keeps the main listing image separate from the Amazon customization preview', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      listingSnapshot: { productImageUrl: 'https://example.test/main-listing.jpg' },
      customizationSnapshot: { listingPreviewImageUrl: 'https://example.test/customization-preview.jpg' },
    });

    expect(dto).toMatchObject({
      mainListingImageUrl: 'https://example.test/main-listing.jpg',
      amazonCustomizationPreviewUrl: 'https://example.test/customization-preview.jpg',
      productImageUrl: 'https://example.test/main-listing.jpg',
    });
  });

  test('summary task exposes all QC preview file checks', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      fileChecks: [{
        _id: 'psd-check',
        slotKey: 'PSD_TEMPLATE',
        slotLabel: 'Template',
        required: true,
        sourceType: 'PSD_TEMPLATE',
        inputAssetId: '660000000000000000000901',
        outputAssetId: '660000000000000000000902',
        scaleStatus: 'SCALED',
        qcStatus: 'PENDING',
      }, {
        _id: 'front-check',
        slotKey: 'FRONT',
        slotLabel: 'Front',
        required: true,
        sourceType: 'CUSTOMER_IMAGE',
        inputAssetId: '660000000000000000000903',
        outputAssetId: '660000000000000000000904',
        scaleStatus: 'SCALED',
        qcStatus: 'PENDING',
      }],
    });

    expect(dto.qcPreviewFileChecks).toEqual([
      expect.objectContaining({
        id: 'psd-check',
        slotLabel: 'Template',
        required: true,
        inputAssetDownloadUrl: '/api/media/assets/660000000000000000000901/download',
        outputAssetDownloadUrl: '/api/media/assets/660000000000000000000902/download',
        outputStatus: 'UPLOADED',
      }),
      expect.objectContaining({
        id: 'front-check',
        slotLabel: 'Front',
        required: true,
        inputAssetDownloadUrl: '/api/media/assets/660000000000000000000903/download',
        outputAssetDownloadUrl: '/api/media/assets/660000000000000000000904/download',
        outputStatus: 'UPLOADED',
      }),
    ]);
  });

  test('QC summary keeps review data without scale context or submission payloads', () => {
    const dto = toQcTaskSummaryDto({
      _id: '660000000000000000100001',
      orderItemId: '660000000000000000000401',
      status: 'QC_PENDING',
      scaleStatus: 'SCALED',
      qcStatus: 'PENDING',
      orderItemSnapshot: { externalOrderId: 'ORD-1', sku: 'SKU-1' },
      customizationSnapshot: { customerInputs: { texts: [] }, imageAssets: [] },
      fileChecks: [{
        _id: 'front-check',
        slotKey: 'FRONT',
        required: true,
        sourceType: 'CUSTOMER_IMAGE',
        inputAssetId: '660000000000000000000901',
        outputAssetId: '660000000000000000000902',
        scaleStatus: 'SCALED',
        qcStatus: 'PENDING',
      }, {
        _id: 'template-check',
        slotKey: 'PSD_TEMPLATE',
        required: true,
        sourceType: 'PSD_TEMPLATE',
        inputAssetId: '660000000000000000000903',
        scaleStatus: 'NOT_REQUIRED',
        qcStatus: 'NOT_READY',
      }],
    });

    expect(dto).toMatchObject({
      id: '660000000000000000100001',
      qcStatus: 'PENDING',
      orderItem: { externalOrderId: 'ORD-1', sku: 'SKU-1' },
    });
    expect(dto).not.toHaveProperty('scaleContext');
    expect(dto).not.toHaveProperty('vendorSubmission');
    expect(dto.qcPreviewFileChecks).toEqual([
      expect.objectContaining({ id: 'front-check', outputRequired: true, outputStatus: 'UPLOADED' }),
      expect.objectContaining({ id: 'template-check', outputRequired: false, outputStatus: 'NOT_REQUIRED' }),
    ]);
  });

  test('QC summary retains assignee identity for legacy self-review protection', () => {
    expect(toQcTaskSummaryDto({
      _id: 'task', assignedDesignUserId: 'designer', csAssigneeId: 'worker',
      fileChecks: [{ outputAssetId: 'asset', outputWorkerId: null }],
    })).toMatchObject({
      assignedDesignUserId: 'designer', csAssigneeId: 'worker',
      qcPreviewFileChecks: [expect.objectContaining({ outputWorkerId: null })],
    });
  });

  test('summary task exposes the same workflow stage as the order workbench', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      status: 'NEED_SCALE',
      scaleStatus: 'NEED_SCALE',
      blockers: [],
      orderSnapshot: { addressValidationStatus: 'VALID' },
      orderItemSnapshot: {
        status: 'CUSTOMIZATION_PENDING',
        customizationRawSummary: { hasCustomization: false },
      },
      listingSnapshot: { psdStatus: 'PRESENT', psdTemplateAssetId: '660000000000000000000901' },
      vendorProductSnapshot: { _id: '660000000000000000000701', name: 'Vendor product' },
      vendorCostCenterSnapshot: { _id: '660000000000000000000702', name: 'Cost center' },
    });

    expect(dto.workflow).toMatchObject({
      stage: 'READY_FOR_SCALE',
      owner: 'SCALE',
      nextActions: ['ASSIGN_SCALE'],
    });
  });

  test('summary task exposes Fulfillment Plan size and color from the selected cost center', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      vendorCostCenterSnapshot: {
        _id: '660000000000000000000702',
        name: '8cm / Black',
        standardSize: '8cm',
        standardColor: 'Black',
      },
    });

    expect(dto.vendorCostCenter).toMatchObject({
      standardSize: '8cm',
      standardColor: 'Black',
    });
  });

  test('summary task exposes channel, order, seller, group, and timestamps', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      orderItemId: '660000000000000000000401',
      orderItemSnapshot: {
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        status: 'NEED_PRODUCTION',
        sku: 'J2605-ABC',
      },
      orderSnapshot: {
        status: 'PROCESSING',
        assignedStaffId: '660000000000000000000904',
      },
      orderOwnerUser: {
        accountId: '660000000000000000000904',
        fullName: 'Order Owner',
        employeeCode: 'CS01',
      },
      sellerUser: {
        employeeCode: 'J2605',
        fullName: 'Seller User',
      },
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      updatedAt: new Date('2026-07-02T00:00:00.000Z'),
    });

    expect(dto).toMatchObject({
      salesChannelCode: 'AMAZON',
      marketplaceCode: 'AMAZON_US',
      orderStatus: 'PROCESSING',
      orderOwnerId: '660000000000000000000904',
      orderOwner: { id: '660000000000000000000904', fullName: 'Order Owner', employeeCode: 'CS01' },
      seller: { employeeCode: 'J2605', name: 'Seller User' },
      createdAt: new Date('2026-07-01T00:00:00.000Z'),
      updatedAt: new Date('2026-07-02T00:00:00.000Z'),
    });
    expect(dto).not.toHaveProperty('groupId');
    expect(dto).not.toHaveProperty('groupType');
    expect(dto).not.toHaveProperty('scaleBy');
  });

  test('summary task exposes clean assignment user aliases while keeping legacy names', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      assignedDesignUserId: '660000000000000000000901',
      qcBy: '660000000000000000000902',
      csAssigneeId: '660000000000000000000903',
      csAssignedBy: '660000000000000000000904',
      csAssignedAt: new Date('2026-07-05T00:00:00.000Z'),
      csStatus: 'IN_PROGRESS',
      csNote: 'Confirm customer crop before scale',
      scaleByUser: {
        accountId: '660000000000000000000901',
        fullName: 'Scale User',
        employeeCode: 'SC01',
      },
      qcByUser: {
        accountId: '660000000000000000000902',
        fullName: 'QC User',
        employeeCode: 'QC01',
      },
      csAssigneeUser: {
        accountId: '660000000000000000000903',
        fullName: 'CS User',
        employeeCode: 'CS02',
      },
      vendorSubmission: {
        id: '660000000000000000129001',
        status: 'FAILED',
        failedAt: new Date('2026-07-06T00:00:00.000Z'),
        failureReason: 'Vendor rejected payload',
      },
    });

    expect(dto.assignedDesigner).toEqual({
      id: '660000000000000000000901',
      fullName: 'Scale User',
      employeeCode: 'SC01',
    });
    expect(dto.qcUser).toEqual({
      id: '660000000000000000000902',
      fullName: 'QC User',
      employeeCode: 'QC01',
    });
    expect(dto.csAssignee).toEqual({
      id: '660000000000000000000903',
      fullName: 'CS User',
      employeeCode: 'CS02',
    });
    expect(dto).toMatchObject({
      csAssigneeId: '660000000000000000000903',
      csAssignedBy: '660000000000000000000904',
      csStatus: 'IN_PROGRESS',
      csNote: 'Confirm customer crop before scale',
      vendorSubmission: {
        id: '660000000000000000129001',
        status: 'FAILED',
        failureReason: 'Vendor rejected payload',
      },
    });
    expect(dto).not.toHaveProperty('scaleByUser');
    expect(dto).not.toHaveProperty('qcByUser');
  });

  test('summary task defaults missing CS workflow fields to unassigned', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
    });

    expect(dto).toMatchObject({
      csAssigneeId: null,
      csStatus: 'UNASSIGNED',
      csNote: null,
    });
    expect(dto).not.toHaveProperty('csAssignee');
  });

  test('summary task keeps design-critical mapping data but strips raw snapshot noise', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      orderItemId: '660000000000000000000401',
      orderItemSnapshot: {
        externalOrderId: 'ORDER-1',
        externalItemId: 'ITEM-1',
        externalAccountId: 'SELLER-1',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        asin: 'B001',
        sku: 'J2605-ABC',
        title: 'Custom item',
        status: 'NEED_PRODUCTION',
      },
      listingSnapshot: {
        _id: '660000000000000000000501',
        shopId: '660000000000000000000201',
        salesChannelCode: 'AMAZON',
        marketplaceCode: 'AMAZON_US',
        sku: 'J2605-ABC',
        asin: 'B001',
        title: 'Listing title',
        internalTemplateId: {
          _id: '660000000000000000000601',
          code: 'TPL',
          name: 'Template',
          __v: 9,
        },
        psdStatus: 'READY',
        costCenterStatus: 'READY',
        status: 'ACTIVE',
        qcStatus: 'APPROVED',
        rejectionReason: 'raw-noise',
        createdAt: new Date(),
        __v: 1,
      },
      templateSnapshot: {
        _id: '660000000000000000000601',
        code: 'TPL',
        name: 'Template',
        artworkSlots: [{ key: 'FRONT', label: 'Front' }],
        designAssets: [{ assetId: '660000000000000000000901' }],
        requiredFields: ['name'],
        description: 'raw-noise',
        __v: 1,
      },
      customizationSnapshot: {
        payloadId: '660000000000000000000701',
        status: 'PARSED',
        needsReview: false,
        customerInputs: { texts: [{ label: 'Name', value: 'Ava' }] },
        imageAssets: [{
          assetId: '660000000000000000000902',
          filename: 'photo.png',
          mimeType: 'image/png',
          size: 12,
          sha256: 'raw-noise',
        }],
      },
      vendorProductSnapshot: {
        id: '660000000000000000000801',
        code: 'VP1',
        name: 'Vendor Product',
        vendor: { id: 'vendor-1', name: 'Vendor' },
        raw: 'noise',
      },
      vendorCostCenterSnapshot: {
        id: '660000000000000000000802',
        code: 'CC1',
        baseCostAmount: 100,
        currency: 'USD',
        raw: 'noise',
      },
    });

    expect(dto).toMatchObject({
      orderItem: {
        externalOrderId: 'ORDER-1',
        externalItemId: 'ITEM-1',
        sku: 'J2605-ABC',
        title: 'Custom item',
      },
      customization: {
        payloadId: '660000000000000000000701',
        customerInputs: { texts: [{ label: 'Name', value: 'Ava' }] },
        imageAssets: [{
          assetId: '660000000000000000000902',
          assetDownloadUrl: '/api/media/assets/660000000000000000000902/download',
          filename: 'photo.png',
        }],
      },
      vendorProduct: {
        id: '660000000000000000000801',
        code: 'VP1',
        name: 'Vendor Product',
      },
      vendorCostCenter: {
        id: '660000000000000000000802',
        code: 'CC1',
        baseCostAmount: 100,
        currency: 'USD',
      },
      scaleContext: {
        use: {
          listing: {
            id: '660000000000000000000501',
            sku: 'J2605-ABC',
            title: 'Listing title',
            psdStatus: 'READY',
            costCenterStatus: 'READY',
          },
          template: {
            id: '660000000000000000000601',
            code: 'TPL',
            artworkSlots: [{ key: 'FRONT', label: 'Front' }],
            designAssets: [{ assetId: '660000000000000000000901' }],
          },
        },
      },
    });
    expect(dto).not.toHaveProperty('listing');
    expect(dto).not.toHaveProperty('internalTemplate');
    expect(dto.scaleContext.use.listing).not.toHaveProperty('__v');
    expect(dto.scaleContext.use.listing).not.toHaveProperty('rejectionReason');
    expect(dto.scaleContext.use.listing).not.toHaveProperty('internalTemplate');
    expect(dto.customization.imageAssets[0]).not.toHaveProperty('sha256');
    expect(dto.vendorProduct).not.toHaveProperty('raw');
    expect(dto.vendorCostCenter).not.toHaveProperty('raw');
  });

  test('scaleContext tells FE why a task is blocked and which data is still usable', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      status: 'BLOCKED',
      scaleStatus: 'NEED_SCALE',
      blockers: ['TEMPLATE_NOT_FOUND', 'PSD_MISSING'],
      customizationSnapshot: {
        customerInputs: { texts: [{ label: 'Name', value: 'Christie' }] },
        imageAssets: [{ assetId: '660000000000000000000902', filename: 'photo.jpg' }],
      },
      vendorProductSnapshot: {
        id: '660000000000000000000801',
        code: 'VP1',
        name: 'Vendor Product',
      },
      vendorCostCenterSnapshot: {
        id: '660000000000000000000802',
        code: 'CC1',
        baseCostAmount: 100,
        currency: 'USD',
      },
      fileChecks: [{
        _id: '660000000000000000100003',
        slotKey: 'PSD_TEMPLATE',
        sourceType: 'PSD_TEMPLATE',
        inputAssetId: null,
        scaleStatus: 'NOT_REQUIRED',
        qcStatus: 'NOT_READY',
        blockers: ['PSD_MISSING'],
      }],
    });

    expect(dto.scaleContext).toMatchObject({
      status: 'BLOCKED',
      canScale: false,
      missingRequirements: [
        { code: 'INTERNAL_TEMPLATE' },
        { code: 'PSD_TEMPLATE' },
      ],
      use: {
        template: null,
        psdTemplate: { assetId: null, status: 'MISSING' },
      },
    });
    expect(dto.customization.imageAssets[0]).toMatchObject({
      assetId: '660000000000000000000902',
      assetDownloadUrl: '/api/media/assets/660000000000000000000902/download',
    });
    expect(dto.scaleContext.use).not.toHaveProperty('customerImages');
    expect(dto.scaleContext.use).not.toHaveProperty('customization');
    expect(dto.scaleContext.use).not.toHaveProperty('vendorProduct');
    expect(dto.scaleContext.use).not.toHaveProperty('vendorCostCenter');
  });

  test('scaleContext tells FE which customer image slot is ready to scale', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      status: 'NEED_SCALE',
      scaleStatus: 'NEED_SCALE',
      blockers: ['SCALED_OUTPUT_MISSING'],
      listingSnapshot: {
        _id: '660000000000000000000501',
        sku: 'J2605-ABC',
        title: 'Listing',
        psdTemplateAssetId: '660000000000000000000901',
        previewAssetId: '660000000000000000000904',
        previewAssetPreviewUrl: 'https://res.cloudinary.com/demo/image/upload/listing-preview.jpg',
      },
      templateSnapshot: {
        _id: '660000000000000000000601',
        code: 'TPL',
        artworkSlots: [{ key: 'FRONT', label: 'Front' }],
      },
      customizationSnapshot: {
        customerInputs: { texts: [{ label: 'Name', value: 'Ava' }] },
        imageAssets: [{ assetId: '660000000000000000000902', filename: 'photo.jpg' }],
      },
      vendorProductSnapshot: {
        id: '660000000000000000000801',
        code: 'VP1',
      },
      vendorCostCenterSnapshot: {
        id: '660000000000000000000802',
        code: 'CC1',
      },
      fileChecks: [{
        _id: '660000000000000000100004',
        slotKey: 'FRONT',
        slotLabel: 'Front',
        required: true,
        sourceType: 'CUSTOMER_IMAGE',
        inputAssetId: '660000000000000000000902',
        inputSourceLabel: 'Front upload',
        inputSlotKey: 'FRONT',
        inputImageName: 'front.png',
        outputAssetId: null,
        scaleStatus: 'NEED_SCALE',
        qcStatus: 'NOT_READY',
        blockers: ['SCALED_OUTPUT_MISSING'],
      }],
    });

    expect(dto.scaleContext).toMatchObject({
      status: 'READY_TO_SCALE',
      canScale: true,
      missingRequirements: [],
      use: {
        template: { id: '660000000000000000000601', code: 'TPL' },
        psdTemplate: {
          assetId: '660000000000000000000901',
          assetDownloadUrl: '/api/media/assets/660000000000000000000901/download',
          status: 'READY',
        },
        listing: {
          previewAssetId: '660000000000000000000904',
          previewAssetDownloadUrl: '/api/media/assets/660000000000000000000904/download',
        },
        scaleSlots: [{
          fileCheckId: '660000000000000000100004',
          slotKey: 'FRONT',
          inputAssetId: '660000000000000000000902',
          inputAssetDownloadUrl: '/api/media/assets/660000000000000000000902/download',
          inputSourceLabel: 'Front upload',
          inputSlotKey: 'FRONT',
          inputImageName: 'front.png',
          outputStatus: 'MISSING',
        }],
      },
    });
  });

  test('exposes etsyListingId and salesChannelCode on orderItem and scaleContext listing', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      salesChannelCode: 'ETSY',
      orderItemSnapshot: {
        externalOrderId: 'ETSY-123',
        externalItemId: 'TX-456',
        salesChannelCode: 'ETSY',
        etsyListingId: '987654321',
        title: 'Customized Etsy Mug',
      },
      listingSnapshot: {
        _id: '660000000000000000000501',
        etsyListingId: '987654321',
        sku: 'ETSY-SKU-1',
      },
    });

    expect(dto.orderItem).toMatchObject({
      salesChannelCode: 'ETSY',
      etsyListingId: '987654321',
      externalOrderId: 'ETSY-123',
    });
    expect(dto.scaleContext.use.listing).toMatchObject({
      etsyListingId: '987654321',
      sku: 'ETSY-SKU-1',
    });
  });

  test('scaleContext allows manual output without internal template', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100001',
      status: 'QC_PENDING',
      scaleStatus: 'SCALED',
      qcStatus: 'PENDING',
      blockers: [],
      listingSnapshot: {
        _id: '660000000000000000000501',
        sku: 'J2605-ABC',
        title: 'Listing',
        psdTemplateAssetId: '660000000000000000000901',
      },
      templateSnapshot: null,
      vendorProductSnapshot: {
        id: '660000000000000000000801',
        code: 'VP1',
      },
      vendorCostCenterSnapshot: {
        id: '660000000000000000000802',
        code: 'CC1',
      },
      fileChecks: [{
        _id: '660000000000000000100004',
        slotKey: 'FRONT',
        slotLabel: 'Front',
        required: false,
        sourceType: 'CUSTOMER_IMAGE',
        inputAssetId: '660000000000000000000902',
        outputAssetId: '660000000000000000000903',
        scaleStatus: 'SCALED',
        qcStatus: 'PENDING',
        blockers: [],
      }],
    });

    expect(dto.scaleContext).toMatchObject({
      status: 'READY_FOR_QC_MANUAL',
      canScale: false,
      missingRequirements: [],
      warnings: [{ code: 'INTERNAL_TEMPLATE_MISSING_MANUAL_MODE' }],
      use: {
        template: null,
        scaleSlots: [{
          slotKey: 'FRONT',
          outputAssetId: '660000000000000000000903',
          outputStatus: 'UPLOADED',
        }],
      },
    });
  });

  test('summary task exposes etsyListingId and salesChannelCode for Etsy scale tasks', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100099',
      salesChannelCode: 'ETSY',
      orderItemSnapshot: {
        externalOrderId: '4220617020',
        externalItemId: '987654321',
        salesChannelCode: 'ETSY',
        etsyListingId: '1793859852095',
        externalListingId: '1793859852095',
        sku: 'TEST-SKU',
      },
      listingSnapshot: {
        _id: '660000000000000000000999',
        salesChannelCode: 'ETSY',
        etsyListingId: '1793859852095',
        sku: 'TEST-SKU',
      },
    });

    expect(dto).not.toHaveProperty('listing');
    expect(dto.orderItem).toMatchObject({
      salesChannelCode: 'ETSY',
      etsyListingId: '1793859852095',
      externalListingId: '1793859852095',
    });
    expect(dto.scaleContext.use.listing).toMatchObject({
      salesChannelCode: 'ETSY',
      etsyListingId: '1793859852095',
    });
  });

  test('includes seller avatarUrl when sellerUser has avatar', () => {
    const dto = toProductionTaskSummaryDto({
      _id: '660000000000000000100099',
      orderItemSnapshot: { sku: 'J2608-SHIRT-01' },
      sellerUser: {
        fullName: 'Nguyễn Thị Hải Yến',
        avatarUrl: '/api/hr/employee-profiles/6ad097233d3775a03d8c4d13/avatar',
      },
    });

    expect(dto.seller).toMatchObject({
      employeeCode: 'J2608',
      name: 'Nguyễn Thị Hải Yến',
      avatarUrl: '/api/hr/employee-profiles/6ad097233d3775a03d8c4d13/avatar',
    });
  });
});
