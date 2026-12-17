# Shipment API

`shipment` owns tracking state after a vendor submission has been submitted. It supports manual tracking, vendor API polling, and vendor tracking webhooks; it does not call carrier APIs, buy labels, or support multi-package shipments.

## Auth

All endpoints require:

```text
Authorization: Bearer <accessToken>
```

- Read routes require `SHIPMENTS:READ`.
- Create/update routes require `SHIPMENTS:WRITE`.
- Shop-scoped access is enforced from the shipment `shopId`.
- Vendor tracking webhooks use the provider-specific `x-vendor-webhook-secret`; query tokens and global fallback secrets are rejected.

## Workflow

1. `VendorSubmission.status = SUBMITTED`.
2. A successful or replayed vendor submission automatically ensures the shipment exists.
3. Shipment starts as `TRACKING_PENDING`.
4. A manual vendor may supply a label before dispatch. Store the tracking number with the shipment still in `TRACKING_PENDING`.
5. On dispatch the shipment becomes `SHIPPED`, and the order item transitions through `order.public.transitionItemStatus(..., 'SHIPPED')`.
6. Operator may later mark shipment `DELIVERED`, `EXCEPTION`, `RETURNED`, or `CANCELLED`.

## Manual vendor tracking

Record an external order with `POST /api/vendor-submissions/:id/mark-submitted` and `{ "manual": true, "vendorExternalOrderId": "PO-1", "note": "Placed externally" }`. Both text fields are optional. Requires `VENDOR_SUBMISSIONS:WRITE`. The server verifies the active vendor, current task and shop before creating the pending shipment. An explicit manual integration or a custom vendor without an API binding qualifies. Disconnected native integrations stay on the API workflow.

All four endpoints below require `SHIPMENTS:WRITE`.

| Endpoint | Behavior |
| --- | --- |
| GET `/api/shipments/manual-tracking/options` | Returns `services`, mapping full shipping method names to carriers. |
| POST `/api/shipments/manual-tracking/xlsx` | Accepts one multipart `file` up to 2 MiB. Returns first-sheet `rows` as strings. Format IDs and tracking numbers as text. Formulas are rejected. |
| POST `/api/shipments/manual-tracking/preview` | Accepts optional `shopId` and 1–100 `rows`. Returns `items` in input order with an `issue` or null and a list of `candidates`. This operation never writes. |
| PATCH `/api/shipments/:id/manual-tracking` | Applies one reviewed row with the candidate's `expectedUpdatedAt`. Returns a shipment. A stale update returns 409. |

Use the following columns in the pending CSV, pasted table or workbook.

```text
Order ID,Vendor Order ID,Carrier,Shipping Method,Tracking Number,Ship Date
111-2222222-3333331,PO-1,UPS,UPS Ground,1Z1234567890,2025-10-02
```

Send the first two columns as `externalOrderId` and `vendorExternalOrderId` for exact matching. At least one must be present. If both are present they must agree. For ambiguous matches choose a `shipmentId` and preview again. Duplicate or already tracked shipments cannot be bulk applied.

Preview and PATCH share the following tracking fields. Only PATCH requires the version timestamp.

```json
{
  "carrier": "UPS",
  "vendorShipMethod": "UPS Ground",
  "trackingNumber": "1Z1234567890",
  "shipDate": "2025-10-02",
  "expectedUpdatedAt": "2025-10-02T18:00:00.000Z"
}
```

Leave `shipDate` blank for labels. A Pacific calendar date confirms dispatch. An existing code requires explicit `replace: true` when confirming or editing. A shipped item cannot revert to a label. Ordinary edits require a pending or failed marketplace confirmation. Manual shipment edits and marketplace command creation check the stored version before committing. Sending a command does not confirm marketplace acceptance.

### Filter and export pending tracking

For tracked shipments, `GET /api/fulfillment/orders?view=table` includes `amazonPreview` with normalized `trackingNumber`, `carrierCode`, `shipMethod` and Pacific `shipDate` (YYYY-MM-DD). Missing values are null. `shipDateEstimated: true` marks an estimated date. This read-only preview uses shipment data and does not confirm dispatch or change the stored tracking number.

Use `GET /api/fulfillment/orders?view=table&fresh=true` with the active filters when exporting pending tracking. Submitted API and manual vendor rows include `vendorId` when available. Pending shipment rows include their stored `marketplaceConfirmationStatus` so the export can exclude submitted and confirmed uploads. The table keeps the existing shop and seller access rules.

Use `sort=-lastTrackingCheckedAt` for newest tracking checks first, or `sort=lastTrackingCheckedAt` for oldest first. The order takes its latest check from visible, current shipments. Orders without a check come last in both directions. Ties use the most recent order update, then order and shop IDs. Sorting applies before pagination. Omitting `sort` keeps the API default of `-updatedAt`.

For exact batch matching, pass `externalOrderIds=111-2222222-3333331,111-2222222-3333332`. Supply 1–100 comma-separated values, up to 160 characters per ID and 4,000 characters in total. The server trims values, removes duplicates and matches the displayed order ID case-sensitively before pagination. Other filters still apply. Empty entries and combining the batch with the partial search `externalOrderId` return HTTP 400. The same batch filter applies to `GET /api/fulfillment/pending-tracking/shipment-ids` and `POST /api/fulfillment/tracking-recheck-jobs`.

### Import before API vendor tracking arrives

Preview candidates include `provider`. An API shipment must belong to a matching, submitted vendor order with a supported tracking identity. Both direct entry and import require an empty tracking number and `TRACKING_PENDING` for the initial label. The fulfillment table supplies the submitted SKU and the pending shipment's `updatedAt` for guarded direct entry. Saving retains the API provider and sets `awaitingVendorTracking`. A ship date is a dispatch confirmation. Enter it only after the shipment actually left.

Both scheduled vendor checks and operator rechecks include these shipments, even after Amazon confirmation. A missing or invalid vendor number leaves the import in place. Matching numbers clear the flag without reopening the Amazon confirmation. A different valid number replaces the provisional one and records both codes in the order timeline and audit. A shipped record returns to `PENDING` with `trackingChanged` for operator review. Scheduled Amazon uploads exclude these changed records. A successful confirmation clears the badge.

During `SUBMITTED`, edits and reconciliation are locked. A background worker retains the response in the poll record and retries on its next scheduled check after the result. An operator can also recheck once the result is available. Automatic reconciliation requires vendor polling to be enabled. Manual-only vendors never participate.

### Correct a confirmed tracking number

Use the single-shipment PATCH for a `SHIPPED` shipment with an existing tracking number and `CONFIRMED` marketplace status when the provider is `MANUAL` or the shipment is still awaiting vendor tracking. Send a different tracking number, a valid carrier and service, the dispatch date, both flags and a nonblank reason in `note` (up to 1,000 characters after trimming).

```json
{
  "carrier": "UPS",
  "vendorShipMethod": "UPS Ground",
  "trackingNumber": "1Z1234567891",
  "shipDate": "2025-10-02",
  "expectedUpdatedAt": "2025-10-03T18:00:00.000Z",
  "replace": true,
  "reopenConfirmed": true,
  "note": "Vendor replaced the original label"
}
```

The shipment stays `SHIPPED`. Its marketplace status returns to `PENDING` with `trackingChanged` for operator review. Scheduled uploads skip the correction. An API shipment still awaiting the vendor retains that flag. The update clears `marketplaceConfirmedAt`, `marketplaceSubmissionId` and `trackingUrl` without submitting a command. The original shipment note stays intact. The order timeline records the reason and both tracking numbers. Audit records the actor, tracking and status changes, previous submission ID and reason presence.

Invalid input returns 400. A stale version, ineligible state or in-flight `SUBMITTED` shipment returns 409. Corrections require audit logging and return 503 when disabled. Bulk preview keeps confirmed shipments locked.

## Endpoints

### GET `/api/shipments`

Query:

- `status`: `TRACKING_PENDING`, `SHIPPED`, `DELIVERED`, `EXCEPTION`, `RETURNED`, `CANCELLED`
- `vendorSubmissionId`
- `orderId`
- `orderItemId`
- `shopId`
- `carrier`
- `dateFrom`, `dateTo`
- `page`
- `limit`

### GET `/api/shipments/summary`

Query:

- `status`
- `shopId`
- `carrier`
- `dateFrom`, `dateTo`

Response:

```json
{
  "total": 100,
  "trackingPending": 20,
  "shipped": 50,
  "delivered": 25,
  "exception": 3,
  "cancelled": 2,
  "byStatus": {},
  "byCarrier": []
}
```

### GET `/api/shipments/:id`

Returns one shipment.

### GET `/api/shipments/order-items/:orderItemId`

Returns the latest shipment for an order item, or `null`.

### POST `/api/shipments/from-vendor-submissions/:vendorSubmissionId`

Creates a `TRACKING_PENDING` shipment from a submitted vendor submission.

Rules:

- vendor submission must be `SUBMITTED`
- repeated create for the same active vendor submission returns the existing shipment
- order item is transitioned to `TRACKING_PENDING`

### PATCH `/api/shipments/:id/tracking`

For a `MANUAL` shipment use the manual tracking endpoint above.

Body:

```json
{
  "carrier": "USPS",
  "trackingNumber": "<trackingNumber>",
  "trackingUrl": "<trackingUrl>",
  "note": "Vendor tracking"
}
```

Rules:

- `carrier` and `trackingNumber` are required
- shipment status becomes `SHIPPED`
- `shippedAt` is set if empty
- order item is transitioned to `SHIPPED`
- `TRACKING_AVAILABLE` is appended to the order timeline

### PATCH `/api/shipments/:id/status`

Body:

```json
{
  "status": "DELIVERED",
  "note": "Delivered by carrier"
}
```

Allowed statuses:

- `DELIVERED`
- `EXCEPTION`
- `RETURNED`
- `CANCELLED`

`DELIVERED` sets `deliveredAt`. When all non-cancelled items in the Order have delivered Shipments, the parent Order is marked delivered. `DELIVERED`, `RETURNED`, and `CANCELLED` are terminal states.

### POST `/api/shipments/:id/recheck`

Requires `SHIPMENTS:WRITE`. The server loads the Shipment and derives vendor, provider, and vendor external order ID from its Vendor Submission snapshot. The request has no provider identity body.

### POST `/api/shipments/vendor-tracking/recheck`

Requires `SHIPMENTS:WRITE`.

Compatibility endpoint for batch/internal callers. `vendorSubmissionId` is required; `provider` and `externalOrderId` are optional match-only fields and mismatches are rejected before a provider request.

Body:

```json
{
  "provider": "MERCHIZE",
  "externalOrderId": "<vendorExternalOrderId>",
  "dateFrom": "2026-06-01",
  "dateTo": "2026-07-17",
  "vendorSubmissionId": "<vendorSubmissionId>"
}
```

Behavior:

- with submitted `vendorSubmissionId`: creates/reuses a `TRACKING_PENDING` shipment; it updates tracking only when a usable tracking number is returned
- with submitted `vendorSubmissionId` and no usable tracking: returns the pending shipment without setting `SHIPPED`, transitioning the order item, or appending a tracking timeline event
- `dateFrom` / `dateTo` are the internal date filter contract; each adapter maps them to vendor-specific params/body when supported
- unsupported provider returns `400 VALIDATION_ERROR`
- vendor API errors return `409 CONFLICT_ERROR` with provider/status context only

Tracking safety invariants:

| Input | Result |
| --- | --- |
| Same tracking replay after `DELIVERED` | `200`; shipment record is unchanged, but an interrupted order-status or idempotent timeline handoff may be repaired |
| Changed tracking after `DELIVERED` | `409 CONFLICT_ERROR` |
| Webhook with no usable tracking number | `202 TRACKING_NOT_FOUND`, no shipment or item-status mutation |
| Read-only recheck without `vendorSubmissionId` and no usable tracking | `200`, normalized result only, no DB mutation |
| Submission-bound recheck with no usable tracking | `200`, `TRACKING_PENDING` shipment may be created/reused; no `SHIPPED` or tracking-timeline mutation |
| Webhook cannot resolve a submission | `202 SUBMISSION_NOT_FOUND`, sanitized `SKIPPED` log |
| Batch recheck vendor failure | one `FAILED` row; remaining rows continue |

### POST `/api/shipments/vendor-tracking/recheck-submitted`

Requires `SHIPMENTS:WRITE`.

Batch rechecks submitted vendor submissions that already have `provider` and `vendorExternalOrderId`. This is the manual trigger behind the optional scheduler.

Body:

```json
{
  "provider": "PRINTWAY",
  "shopId": "<shopId>",
  "limit": 50
}
```

Rules:

- `limit` defaults to `50` and is capped at `100`
- submitted submissions without tracking references are ignored by the source query
- delivered shipments are skipped
- each item is isolated; one vendor API failure does not fail the whole batch
- the source query is bounded to at most `100` submissions, even when a larger limit is requested
- the endpoint may create/reuse a shipment and update tracking when vendor tracking is found

Response:

```json
{
  "checked": 20,
  "applied": 12,
  "skipped": 7,
  "failed": 1,
  "items": []
}
```

Tracking credentials are resolved from the persisted Vendor integration using `vendorId + provider`; live adapters never fall back to shared environment credentials.

### GET `/api/shipments/vendor-webhooks/:provider`

Verifies a provider webhook endpoint. Requires the provider-specific webhook secret header.

```text
x-vendor-webhook-secret: <secret>
```

Secret lookup:

1. `VENDOR_WEBHOOK_SECRET_<PROVIDER>`
2. `VENDOR_WEBHOOK_SECRET`

### POST `/api/shipments/vendor-webhooks/:provider`

Receives vendor tracking webhooks and normalizes common payload shapes.

Body should include `vendorSubmissionId`, `orderItemId`, or a vendor order id such as `vendorExternalOrderId` / `order_id`.

Example:

```json
{
  "vendorSubmissionId": "<vendorSubmissionId>",
  "tracking": {
    "trackingNumber": "<trackingNumber>",
    "carrierName": "USPS",
    "url": "<trackingUrl>"
  },
  "status": "shipped"
}
```

Behavior:

- missing submission returns `202` with `SUBMISSION_NOT_FOUND`
- missing tracking returns `202` with `TRACKING_NOT_FOUND`
- missing tracking does not transition the shipment or order item
- unresolved submissions are logged as `SKIPPED` outcomes with a sanitized raw payload; secret, token, authorization, and password keys are stripped
- if only vendor order id is provided, shipment resolves `provider + vendorExternalOrderId`
- valid tracking creates shipment if needed, updates tracking, and logs success
- `status=delivered` also marks shipment `DELIVERED`

### GET `/api/shipments/vendor-webhooks/logs`

Requires `SHIPMENTS:READ` or `SHIPMENTS:WRITE`.

Global readers see all webhook logs, including unresolved legacy logs with a `null` `shopId`. Scoped readers see only logs for their allowed `shopId` values; unresolved or legacy `null`-shop logs are not visible to scoped readers.

Query:

- `provider`
- `outcome`: `SUCCESS`, `ERROR`, `SKIPPED`
- `vendorSubmissionId`
- `orderItemId`
- `dateFrom`
- `dateTo`
- `page`
- `limit`

## Workbench

`GET /api/orders/workbench` includes compact shipment data per item:

```json
{
  "tracking": {
    "shipmentId": "<shipmentId>",
    "carrier": "USPS",
    "trackingNumber": "<trackingNumber>",
    "trackingUrl": "<trackingUrl>",
    "status": "SHIPPED",
    "shippedAt": "2026-07-06T00:00:00.000Z",
    "deliveredAt": null,
    "note": "Vendor tracking"
  }
}
```

## Deferred

- carrier API
- additional vendor tracking adapters
- label purchase
- multi-package shipment
- return/refund handling
- finance reconciliation
