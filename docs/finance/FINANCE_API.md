# Finance API

`finance` owns order-item financial snapshots and read-only settlement cash-flow reporting. V1 still has no vendor invoices, payable reconciliation, or automatic triggers.

## Auth

All endpoints require:

```text
Authorization: Bearer <accessToken>
```

- Read routes require `FINANCE:READ`.
- Recalculate and import routes require `FINANCE:WRITE`.
- Import batch and imported-source-data routes require `FINANCE:READ`; reprocessing a batch requires `FINANCE:WRITE`.
- Shop-scoped access is enforced from the snapshot or loaded order item `shopId`.

## Monthly revenue targets

`GET /api/finance/monthly-revenue-targets/:month` returns the shared USD revenue target for a calendar month (`YYYY-MM`, Asia/Ho_Chi_Minh). The response data is `{ month, targetAmount, canEdit }`. The amount is an integer in USD cents or `null` when the month has no target. Reading requires global `REPORTS:READ` access. The response sets `canEdit` for users with a global `ADMIN` or `SUPER_ADMIN` role.

`PUT /api/finance/monthly-revenue-targets/:month` creates or replaces that month's target and returns the saved value. Send `{ "targetAmount": 5000000 }` to set a target of USD 50,000. Updating requires global `REPORTS:READ` and a global `ADMIN` or `SUPER_ADMIN` role.

## Workflow

1. Mapping resolves a fulfillment plan with `costEstimate`.
2. Marketplace settlement/transaction files populate fee/refund source collections.
3. Ads report files populate daily ad spend collections.
4. Operator or background tooling calls recalculate for an order item.
5. Finance stores a deterministic snapshot of revenue, cost, fee/refund placeholders, and margin.
6. Reports can read finance snapshots without recalculating from order/mapping DTOs.

## Source Collections

- `AdsSpendDaily`: rows from ads report CSV such as `Date`, `Campaign Name`, `Spend`, `7 Day Total Sales`.
- `MarketplaceSettlement`: settlement header rows from Amazon settlement TXT.
- `MarketplaceSettlementLedgerLine`: raw settlement/transaction ledger rows from settlement TXT or transaction CSV.
- `MarketplaceFeeLine`: normalized fee lines used by profit calculation.
- `RefundRecord`: normalized refund lines used by profit calculation.

Settlement files are cash-flow evidence only. Their payout, ledger net, variance, and order-link coverage are reported without being allocated to order profit. Only transaction imports enqueue order-snapshot recalculation.

## Endpoints

### POST `/api/finance/imports/transactions`

Imports marketplace transaction CSV/TXT rows.

Content type: `multipart/form-data`

Form fields:

| Field | Required | Notes |
| --- | --- | --- |
| `file` | yes | CSV/TXT file, max `25MB`. |
| `shopId` | yes | Shop id. |
| `salesChannelCode` | yes | For example `AMAZON`. |
| `marketplaceCode` | yes | For example `AMAZON_US`. |
| `sourceRef` | no | Defaults to `finance-import`. |
| `dryRun` | no | Defaults to `true`. Use `false` to persist. |

For extension imports, send an `Idempotency-Key` header. The API creates a `QUEUED` batch and returns `202 Accepted` with `data.importBatchId`; poll `GET /api/finance/import-batches/:batchId` until `COMPLETED`, `PARTIAL_FAILED`, or `FAILED`. Repeating the same key for the same shop and source type returns the existing batch.

Only one queued/processing import is accepted per shop and source type; a different concurrent request receives `409 Conflict`.

### POST `/api/finance/imports/settlements`

Same multipart contract as transaction import. Use for settlement files; the same `Idempotency-Key` and polling contract applies.

### POST `/api/finance/imports/ads`

Same multipart contract as transaction import. Use for ads report files.

### GET `/api/finance/import-batches`

Returns immutable import batch history. Query filters: `sourceType` (`ADS`, `SETTLEMENTS`, or `TRANSACTIONS`), `shopId`, `salesChannelCode`, `marketplaceCode`, `status` (`QUEUED`, `PROCESSING`, `COMPLETED`, `PARTIAL_FAILED`, or `FAILED`), `dateFrom`, `dateTo`, `page`, and `limit`.

Batch responses also expose `recalculationStatus`, `recalculationTotal`, `recalculationCompleted`, `recalculationFailed`, and `recalculationErrors`. A transaction or settlement batch with linked order items is only fully synchronized when `recalculationStatus` is `COMPLETED`.

Response data:

```json
{ "items": ["FinanceImportBatch"], "total": 0, "page": 1, "limit": 20 }
```

### GET `/api/finance/import-batches/:batchId`

Returns one immutable import batch when the caller has read access to its shop.

### POST `/api/finance/import-batches/:batchId/reprocess`

Replays the stored source asset into a new import batch. The original batch and its source records are never modified.

### GET `/api/finance/imported-data/:sourceType`

Returns paginated, read-only normalized source data. `sourceType` must be `ads`, `settlements`, or `transactions`. Query filters: `importBatchId`, `shopId`, `salesChannelCode`, `marketplaceCode`, `dateFrom`, `dateTo`, `page`, and `limit`.

Response data:

```json
{ "items": ["ImportedSourceRecord"], "total": 0, "page": 1, "limit": 20 }
```

These contracts expose no source-data mutation endpoint.

### GET `/api/finance/settlements`

Returns paginated settlement periods with ledger movement summaries. Query filters: `shopId`, `salesChannelCode`, `marketplaceCode`, `settlementId`, `dateFrom`, `dateTo`, `page`, and `limit`.

Response data includes `items`, `total`, `page`, `limit`, and `summaryByCurrency`. Each settlement item exposes the expected deposit amount plus `ledgerSummary` (`inflowAmount`, `outflowAmount`, `netAmount`, `lineCount`, `linkedCount`, and `unlinkedCount`).

### GET `/api/finance/settlements/:settlementId`

Returns one settlement header and its paginated ledger lines. The path parameter is the settlement document id; ledger lines are matched by the Amazon settlement id stored on that document. Query filters support the same shop/channel/marketplace scope and `dateFrom`, `dateTo`, `page`, and `limit`.

### GET `/api/finance/settlements/:settlementId/order-reconciliation`

Compares released Amazon Transaction fees and refunds against Settlement activity by order and currency within the settlement's shop, sales channel, and marketplace. Fees are net seller fees, including reversals. Settlement refunds use principal, shipping and gift wrap plus their promotion adjustments. Tax amounts are excluded. Use `page`, `limit`, and optional `status` to filter the results.

The response contains `items`, `pagination`, and unfiltered `counts` by status. Each item has `externalOrderId`, `currency`, `status`, `reasons`, `transactionFee`, `settlementFee`, `feeDelta`, `transactionRefund`, `settlementRefund`, and `refundDelta`. Monetary values are minor units. Deltas are Transaction minus Settlement. Transaction amounts and deltas are null when a safe comparison cannot be made.

`MATCHED` means both amounts agree. `NEEDS_REVIEW` flags a difference or ambiguous evidence. `WAITING_TRANSACTION` means released Transaction data is unavailable. If a Transaction has no settlement ID, the comparison uses the order's sale or refund activity only when that activity is associated with a single settlement. A sale and a refund can belong to separate settlements. Results reflect the latest imported data. The comparison does not create fee or refund records or change payout receipt status.

### GET `/api/finance/snapshots`

Query:

- `orderId`
- `externalOrderId`: case-insensitive marketplace order ID search.
- `orderItemId`
- `shopId`
- `salesChannelCode`
- `marketplaceCode`
- `snapshotStatus`: `ESTIMATED`, `MISSING_COST`
- `costStatus`: `PRESENT`, `MISSING`
- `page`
- `limit`

Response:

```json
{
  "items": ["FinanceSnapshot"],
  "pagination": {
    "total": 815,
    "page": 1,
    "limit": 20
  },
  "summaryByCurrency": ["OrderPnlCurrencySummary"]
}
```

All amounts are integer minor units and `summaryByCurrency` is grouped by currency. It uses the same filters and shop access scope as `items`; pagination does not limit the totals.

`items[].orderPnl` is the per-order-item profitability breakdown:

```json
{
  "marketplaceFeeAmount": 300,
  "refundAmount": 200,
  "discountAmount": 100,
  "baseCostAmount": 894,
  "additionalFulfillmentCostAmount": 50,
  "totalCostAmount": 944,
  "totalDeductionAmount": 1544,
  "profitAmount": 2436
}
```

Formula:

```text
profitAmount = customerPaidAmount - marketplaceFeeAmount - refundAmount - discountAmount - totalCostAmount
```

`additionalFulfillmentCostAmount` is `max(totalCostAmount - baseCostAmount, 0)`. When an item has no total fulfillment cost, `baseCostAmount`, `additionalFulfillmentCostAmount`, `totalCostAmount`, `totalDeductionAmount`, and `profitAmount` are `null`.

`summaryByCurrency[]` is the full filtered total for one currency:

```json
{
  "currency": "USD",
  "revenueAmount": 10000,
  "marketplaceFeeAmount": 900,
  "refundAmount": 200,
  "discountAmount": 300,
  "baseCostAmount": 4000,
  "additionalFulfillmentCostAmount": 500,
  "totalCostAmount": 4500,
  "totalDeductionAmount": 5900,
  "profitAmount": 4100,
  "missingCostCount": 0
}
```

If any item in a currency has missing cost, its `totalCostAmount`, `additionalFulfillmentCostAmount`, `totalDeductionAmount`, and `profitAmount` are `null` to avoid presenting an incomplete P&L as final.

Ads spend remains in aggregate financial reports and is excluded from per-order P&L until it can be attributed to an individual order.

### GET `/api/finance/order-items/:orderItemId/snapshot`

Returns the current finance snapshot for an order item, or `null`.

### POST `/api/finance/order-items/:orderItemId/recalculate`

Recalculates and upserts the snapshot for one order item.

Rules:

- revenue is `itemPriceAmount + shippingPriceAmount`
- current fee/refund sources are optional `item.externalData.finance.feeAmount/refundAmount`; missing values default to `0`
- cost is loaded from `mapping.public.getFulfillmentPlanForOrderItem`
- shipment reference is loaded from `shipment.public.getShipmentByOrderItem`
- missing cost estimate stores `snapshotStatus = MISSING_COST`
- repeated recalculation replaces the previous snapshot for the same `orderItemId`

Profit formula:

```text
profit = revenue - fee - refund - baseCost - discount
```

`baseCost` is the `BASE_COST` cost line from the fulfillment plan. `totalCostAmount` remains stored for reporting, but it is not used as the profit base in V1.

### POST `/api/finance/orders/:orderId/recalculate`

Manually recalculates all current order items for one order.

Rules:

- loads items through `order.public.listItemsByOrder(orderId)`
- recalculates each item using the same item-level rules above
- returns compact order totals and the recalculated item snapshots
- does not trigger automatically from mapping, production, vendor submission, or shipment

Response summary:

```json
{
  "orderId": "string",
  "itemCount": 2,
  "recalculatedCount": 2,
  "missingCostCount": 0,
  "summary": {
    "revenueAmount": 1000,
    "baseCostAmount": 400,
    "grossProfitAmount": 500
  }
}
```

### GET `/api/finance/orders/:orderId/summary`

Returns totals from existing finance snapshots for the order.

This endpoint does not recalculate missing item snapshots.

## Snapshot Shape

```json
{
  "id": "string",
  "orderId": "string",
  "externalOrderId": "113-1234567-1234567",
  "orderItemId": "string",
  "shopId": "string",
  "revenue": {
    "customerPaidAmount": 3980,
    "feeAmount": 300,
    "refundAmount": 200,
    "discountAmount": 100,
    "currency": "USD"
  },
  "cost": {
    "baseCostAmount": 894,
    "totalCostAmount": 894,
    "costStatus": "PRESENT",
    "costLines": []
  },
  "margin": {
    "grossProfitAmount": 2486,
    "grossMarginBps": 6246
  },
  "snapshotStatus": "ESTIMATED",
  "calculatedAt": "2026-07-06T00:00:00.000Z"
}
```

## Deferred

- vendor invoice tracking
- payable reconciliation
- landed-cost calculation
- automatic recalculation triggers
