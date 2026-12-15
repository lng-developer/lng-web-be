# Report API

Report APIs are read-only dashboard endpoints. They aggregate live data through module public ports and do not persist report snapshots.

All routes require `REPORTS:READ`.

Common query filters are `dateFrom`, `dateTo`, `shopId`, `salesChannelCode`, `marketplaceCode`, `sellerEmployeeCode`, and `teamId`. Unsupported filters are stripped by validation.

Send `timeZone=Asia/Ho_Chi_Minh` or `timeZone=America/Los_Angeles` to set the reporting calendar. Finance uses inclusive ISO timestamp bounds and groups by the selected local day, with `Asia/Ho_Chi_Minh` as the default. When a time zone is supplied, Ads uses the local calendar dates of those bounds to select whole marketplace reporting days. Ads values retain their source day.

## GET /api/reports/product-sales

Pass both `dateFrom` and `dateTo` as inclusive ISO timestamps, or pass a calendar month such as `?month=2026-12`. For a calendar month, the report derives the order date bounds from the selected time zone, defaulting to `Asia/Ho_Chi_Minh`. The caller's global or shop report access applies in both cases. Cancelled, refunded and replacement orders and lines are excluded.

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
