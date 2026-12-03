const { toDesignTaskDto } = require('../../../src/modules/design/dtos/designTask.dto');

describe('design task listing image', () => {
  test('includes the saved original image when the synchronized URL differs', () => {
    const task = { _id: 'task', listingId: 'listing', listingSnapshot: { id: 'listing' } };
    const original = 'https://m.media-amazon.com/images/I/item.jpg';
    const synchronized = 'https://res.cloudinary.com/shop/image/upload/item.jpg';

    const dto = toDesignTaskDto(task, {
      listingsById: { listing: { productImageUrl: synchronized, imageSync: { sourceUrl: original } } },
    });

    expect(dto.listing).toMatchObject({ productImageUrl: synchronized, productImageFallbackUrl: original });
  });

  test.each([
    ['current.jpg', 'snapshot.jpg', 'current.jpg'],
    [null, 'snapshot.jpg', 'snapshot.jpg'],
    [null, null, 'order.jpg'],
  ])('prefers current image %s over snapshot %s', (current, snapshot, expected) => {
    const task = {
      _id: 'task', taskType: 'PSD_TEMPLATE', listingId: 'listing',
      listingSnapshot: { id: 'listing', productImageUrl: snapshot },
    };
    const dto = toDesignTaskDto(task, {
      listingsById: { listing: { productImageUrl: current } },
      orderContextByListingId: { listing: { productImageUrl: 'order.jpg' } },
    });
    expect(dto.listing.productImageUrl).toBe(expected);
    expect(task.listingSnapshot.productImageUrl).toBe(snapshot);
  });

  test('includes the persisted task and submission timeline', () => {
    const dto = toDesignTaskDto({
      _id: 'task',
      taskType: 'PSD_TEMPLATE',
      listingId: 'listing',
      createdAt: new Date('2026-10-20T01:00:00.000Z'),
      assignedAt: new Date('2026-10-20T02:00:00.000Z'),
      startedAt: new Date('2026-10-20T03:00:00.000Z'),
      submissions: [{
        version: 1,
        status: 'APPROVED',
        submittedAt: new Date('2026-10-20T04:00:00.000Z'),
        approvedAt: new Date('2026-10-20T05:00:00.000Z'),
      }],
    });

    expect(dto.history).toEqual([
      { action: 'Approved (v1)', at: new Date('2026-10-20T05:00:00.000Z') },
      { action: 'Submitted (v1)', at: new Date('2026-10-20T04:00:00.000Z') },
      { action: 'Started', at: new Date('2026-10-20T03:00:00.000Z') },
      { action: 'Assigned', at: new Date('2026-10-20T02:00:00.000Z') },
      { action: 'Created', at: new Date('2026-10-20T01:00:00.000Z') },
    ]);
  });

  test('includes seller avatarUrl when seller profile has avatar', () => {
    const dto = toDesignTaskDto({
      _id: 'task',
      taskType: 'PSD_TEMPLATE',
      listingSnapshot: { sku: 'J2608-SHIRT' },
    }, {
      profilesByEmployeeCode: {
        J2608: {
          employeeCode: 'J2608',
          fullName: 'Nguyễn Thị Hải Yến',
          avatarUrl: '/api/hr/employee-profiles/6ad097233d3775a03d8c4d13/avatar',
        },
      },
    });

    expect(dto.seller).toMatchObject({
      employeeCode: 'J2608',
      fullName: 'Nguyễn Thị Hải Yến',
      avatarUrl: '/api/hr/employee-profiles/6ad097233d3775a03d8c4d13/avatar',
    });
    expect(dto.listing.seller).toMatchObject({
      employeeCode: 'J2608',
      name: 'Nguyễn Thị Hải Yến',
      avatarUrl: '/api/hr/employee-profiles/6ad097233d3775a03d8c4d13/avatar',
    });
  });
});

describe('design task listing design type', () => {
  test.each(['CUSTOM_IMAGE', 'NORMAL', null])('reads current listing type %s without changing priority', (designType) => {
    const dto = toDesignTaskDto({
      _id: 'task', listingId: 'listing', taskType: 'PSD_TEMPLATE', priority: 'NORMAL',
    }, { listingsById: { listing: { designType } } });
    expect(dto.asinType).toBe(designType || 'NORMAL');
    expect(dto.priority).toBe('NORMAL');
  });
});
test('table responses omit history while default and detail contracts preserve it', () => {
  const { toDesignTaskDto } = require('../../../src/modules/design/dtos/designTask.dto');
  const task = { _id: 'task', taskType: 'PSD_TEMPLATE', createdAt: new Date(), submissions: [] };
  expect(toDesignTaskDto(task, { table: true })).not.toHaveProperty('history');
  expect(toDesignTaskDto(task)).toHaveProperty('history');
  expect(toDesignTaskDto(task, { table: true, detail: true }).history).toHaveLength(1);
});

test('falls back sku, title, asin, and etsyListingId from matched listing when snapshot is incomplete', () => {
  const dto = toDesignTaskDto({
    _id: 'task',
    taskType: 'PSD_TEMPLATE',
    listingId: 'listing-1',
    listingSnapshot: {
      id: 'listing-1',
      salesChannelCode: 'AMAZON',
      sku: null,
      title: null,
      asin: null,
    },
  }, {
    listingsById: {
      'listing-1': {
        sku: 'J2608-SHIRT-01',
        title: 'Updated Shirt Title',
        asin: 'B0BACKFILL',
        etsyListingId: '987654321',
      },
    },
  });

  expect(dto.listing).toMatchObject({
    sku: 'J2608-SHIRT-01',
    title: 'Updated Shirt Title',
    asin: 'B0BACKFILL',
    etsyListingId: '987654321',
  });
});
