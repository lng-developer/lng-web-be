# Report API

Routes under `/api/reports` require `REPORTS:READ` and aggregate live data through module public ports. The workspace overview has its own section permissions and optional materialized view.

Common query filters are `dateFrom`, `dateTo`, `shopId`, `salesChannelCode`, `marketplaceCode`, `sellerEmployeeCode`, and `teamId`. Unsupported filters are stripped by validation.

Send `timeZone=Asia/Ho_Chi_Minh` or `timeZone=America/Los_Angeles` to set the reporting calendar. Finance uses inclusive ISO timestamp bounds and groups by the selected local day, with `America/Los_Angeles` as the default. Date-only bounds include the full local days. Ads uses the local calendar dates of those bounds to select whole marketplace reporting days. Ads values retain their source day.

## GET /api/dashboard/overview

Send inclusive ISO timestamps `dateFrom`, `dateTo` and optionally the preceding range `previousDateFrom`, `previousDateTo`. The optional `financeDateFrom` extends daily rows for month-to-date comparisons. Seller ranking starts at `previousDateFrom` and compares against the current period. The other optional filters are `salesChannelCode`, `timeZone` and target `month` (YYYY-MM). The date basis is ORDERED_AT.

The response contains `success` and a `data` object. Each section uses the same DTO as the corresponding standalone API.

| Key | Permission |
| --- | --- |
| orderSummary, previousOrderSummary | ORDERS:READ or ORDERS:WRITE under the existing order scope |
| listingSummary | CATALOG:READ or CATALOG:WRITE under the existing catalog scope |
| dailyProfit, sellerRanking | REPORTS:READ under the existing report and Ads scopes |
| monthlyTarget | Global REPORTS:READ, excluding personal sellers. Only global admins can edit |

An unauthorized section is omitted. `unavailable` lists failed sections so consumers can distinguish a failed read from zero. `asOf` is the finance read timestamp, or request time when there is no cached finance result. Workbench pagination, search, CSV exports and editing monthly targets remain independent.

### Projection rollout

Global daily and seller results share a 25-second Redis entry when Redis is ready. Concurrent identical global reads share one in-flight operation. The cache excludes scoped reads, personal sellers, order counts, listing counts and editable targets.

`DASHBOARD_PROJECTION_MODE` defaults to `off` (live finance sources). Set `shadow` to publish daily records, compare them with live results and return live data without Redis. Check the logs for `Dashboard projection mismatch` and `Dashboard projection failed`. Set `read` after parity checks, or return to `off` to roll back. Modes have separate cache keys.

The `dashboarddailies` collection stores both sets of rows in one atomic document per calendar date and time zone. Full-day global comparisons spanning up to 370 days use this path. On a cache miss the reader compares counts and latest update times for orders, items, snapshots and Ads per day. It replaces changed or absent days in batches and reconciles records older than 24 hours on access. Corrections that bypass timestamps can require a forced rebuild. Scoped users and unsupported ranges always use live reports. Projection errors fall back to live reports.

To compare both time zones without writing, run the following from the backend root with the intended environment selected. Arguments are current start, current end, comparison start and optional finance start. Use windows of at most 366 days including the comparison.

```sh
node tools/scripts/maintenance/dashboardProjection.js 2026-12-01 2026-12-15 2026-11-16 2026-11-01
```

Append `--apply` to rebuild matched windows in the selected database. The script reports counts, durations and equality without logging financial totals or identifiers.

## GET /api/reports/product-sales

Pass both `dateFrom` and `dateTo` as inclusive ISO timestamps, or pass a calendar month such as `?month=2026-12`. For a calendar month, the report derives the order date bounds from the selected time zone, defaulting to `America/Los_Angeles`. The caller's global or shop report access applies in both cases. Cancelled, refunded and replacement orders and lines are excluded.

Each row contains `type`, `size`, `color`, `units` and `unknownQuantityLines`. Missing attributes are returned as null. Units reflect the original marketplace quantity. Lines with an unknown original quantity contribute to the warning count. Clients can combine attribute filters and sum the matching groups.

Pass `includeVendorBreakdown=true` to include `vendorBreakdown` in each row. Each entry groups the original quantities for the vendor assigned to the line's fulfillment plan and includes `vendorId`, `vendorName`, `units` and `unknownQuantityLines`. Unassigned lines remain in the totals under a null vendor ID.

## GET /api/reports/finance/daily

Daily finance totals from `FinanceSnapshot.calculatedAt`.

Query:

- `dateFrom`, `dateTo`
- `shopId`
- `salesChannelCode`
- `marketplaceCode`

Returns compact rows:

- `date`
- `shopId`
- `salesChannelCode`
- `marketplaceCode`
- `itemCount`
- `revenueAmount`
- `baseCostAmount`
- `totalCostAmount` (or `null` when at least one item is missing cost)
- `additionalFulfillmentCostAmount` (or `null` when missing cost)
- `marketplaceFeeAmount`
- `refundAmount`
- `discountAmount`
- `grossProfitAmount`
- `grossMarginBps`
- `missingCostCount`
- `currency`

## GET /api/reports/vendor/performance

Vendor handoff performance from `VendorSubmission`, with shipped counts from `Shipment`.

Query:

- `dateFrom`, `dateTo`
- `shopId`
- `vendorId`
- `page` default `1`
- `limit` default `100`, max `500`

Returns paginated compact rows:

- `items`
- `total`
- `page`
- `limit`

Each item:

- `vendorId`
- `vendorCode`
- `vendorName`
- `readyCount`
- `submittedCount`
- `failedCount`
- `cancelledCount`
- `shippedCount`
- `successRateBps`
- `avgProcessingHours`

## GET /api/reports/finance/daily-profit

Returns daily total-cost P&L rows, including revenue, fees, refunds, discounts, fulfillment cost, gross profit, ads spend, net profit, margin, and missing-cost count.

Daily Summary uses `recognizedNetRevenueAmount` after cancellations, refunds and discounts. `totalCostAmount` includes base cost, shipping and other fulfillment charges. `shippingCostAmount` is nullable when any shipping breakdown or required cost is unavailable. `profitAfterAdsAmount` already deducts marketplace fees, fulfillment and recorded ad spend. It excludes operating costs and stays null for incomplete financial or advertising coverage.

`knownCostAmount` is the subtotal of fulfillment costs for items with a recorded cost. It remains available for dashboard estimates when `missingCostCount` is positive and `totalCostAmount` is null. Estimates do not change reported profit.

The rows also expose `totalCostAmount`, `additionalFulfillmentCostAmount`, `marketplaceFeeAmount`, `refundAmount`, and `discountAmount` so the UI can show each net-profit deduction. Missing fulfillment cost remains `null` rather than being displayed as zero.

## GET /api/reports/finance/orders-profitability

Returns paginated direct P&L per order and currency. It intentionally includes only costs directly recorded against that order; unallocated costs such as account-level ads or operating costs are not estimated per order.

Query:

- common report filters
- `dateBasis` (`CALCULATED_AT` or `ORDERED_AT`)
- `page` default `1`
- `limit` default `20`, max `100`

Returns `{ items, pagination, summaryByCurrency }`. Each item includes `orderId`, `externalOrderId`, `reportDate`, shop/channel/marketplace, `currency`, `itemCount`, `revenueAmount`, `baseCostAmount`, `totalCostAmount`, `marketplaceFeeAmount`, `refundAmount`, `discountAmount`, `profitAmount`, `marginBps`, and `missingCostCount`.

`summaryByCurrency` is an additive selected-filter overview. Each row includes `currency`, `orderCount`, `costedOrderCount`, `missingCostOrderCount`, `revenueAmount`, `totalCostAmount`, `profitAmount`, `marginBps`, `profitableOrderCount`, and `lossOrderCount`. `totalCostAmount`, `profitAmount`, and `marginBps` only aggregate orders whose fulfillment cost is complete; they are not estimated from incomplete orders.

## GET /api/reports/finance/by-seller

For dashboard rankings, pass `rankingCompareFrom` before `dateFrom` and supply `dateTo`. This returns only sellers with positive current revenue, grouped by employee code and currency, with seller name, optional avatar, current item count, revenue and `previousRevenueAmount` for [rankingCompareFrom, dateFrom). Both periods use the same report permissions. A missing prior period returns null. Omit this parameter for the full profitability report.

Returns profitability grouped by seller and currency, including attributed team/department, operating cost, and net profit.

Pass `includeSellerAvatars=true` to include `sellerAvatarUrl` from the seller's employee profile. The field is `null` when no avatar is available. Protected avatar URLs use the existing HR avatar access rules.

## GET /api/reports/finance/seller-daily

Returns one P&L row per calculation date, seller, and currency. It includes revenue, base and additional fulfillment cost, marketplace fee, refund, discount, tax, operating cost, seller-attributed ad spend, and net profit. Rows with missing fulfillment cost keep `totalCostAmount` and `additionalFulfillmentCostAmount` as `null`, and retain `partialGrossProfitAmount` and `partialNetProfitAmount` for their costed items. These subtotals allocate the seller-day operating cost and ad spend by the costed items' share of seller-day revenue; `costedItemCount` declares that coverage.

`salesProfit` supplies Sales Report values in minor currency units. Profit 1 deducts R&C (refund and cancellation adjustment), discount, marketplace fee, and fulfillment total cost (shown as Base Cost in Sales Report) from revenue. Profit 2 deducts Ads and operating cost from Profit 1. Missing inputs mark known subtotals as provisional. The first row per seller and currency can include `salesProfitOnEmptyDates` for days with recorded operating cost or confirmed zero Ads but no order row.

## GET /api/reports/finance/by-team

Returns profitability grouped by team and currency, including seller count, operating cost, and net profit.

## GET /api/reports/buyers/insights

Returns Order buyer totals and new-versus-returning buyer metrics for the selected scope.

## GET /api/reports/ads/channel-performance

Returns ad spend/sales performance grouped by channel, marketplace, and currency, joined with Order new-buyer counts.

## GET /api/reports/ads/by-seller

Returns seller-attributed ad spend and sales metrics. Rows without attribution remain in the unassigned seller bucket.

## GET /api/reports/ads/daily

Returns daily ad spend, sales, impressions, clicks, and conversion metrics.

## GET /api/reports/ads/seller-daily

Returns daily ad management metrics for each attributed employee and currency, including `date`, `sellerEmployeeCode`, `sellerName`, `spendAmount`, `attributedSalesAmount`, `impressions`, `clicks`, `attributedOrdersCount`, `ctrBps`, `conversionBps`, and `cpaAmount`.

## GET /api/reports/operations/overview

Operations counts for dashboard cards.

Query:

- `dateFrom`, `dateTo`
- `shopId`
- `salesChannelCode`
- `marketplaceCode`

Returns:

- `orderItemsByStatus`
- `productionByStatus`
- `productionBlockers`
- `vendorSubmissionsByStatus`
- `shipmentsByStatus`
