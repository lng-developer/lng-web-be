# Order API Guide

The `order` module owns normalized order, order item, and order timeline read models. External imports must enter through `order.public.importExternalOrder()`. The HTTP API exposes order reads plus the small operator actions needed after import: fix shipping address, revalidate address, check item readiness, and mark an item fulfillment-ready.

## Boundary Rules

Order owns:

- normalized order documents
- normalized order item documents
- order and order item lifecycle timeline events
- idempotent normalized-order import through the public port

Order must not own:

- marketplace credentials or SP-API state
- source file parsing
- deep customization parsing
- vendor selection
- production task creation

Source-specific import belongs to `integration`. Raw customization handling belongs to `customization`.

## Auth And RBAC

All non-health endpoints require:

```text
Authorization: Bearer <accessToken>
```

Rules:

- `GET /api/orders/*` requires `ORDERS:READ`.
- `PATCH /api/orders/:orderId/shipping-address`, `PATCH /api/orders/:orderId/buyer`, `PATCH /api/orders/:orderId/shipping-service`, `PATCH /api/orders/:orderId/assigned-staff`, `POST /api/orders/:orderId/validate-address`, `POST /api/orders/items/:orderItemId/mark-fulfillment-ready`, and OrderCase create, resolve, and cancel operations require `ORDERS:WRITE`.
- Global `ORDERS:READ` can read all orders.
- Scoped `ORDERS:READ` can read only orders whose `shopId` is present in `req.auth.scopes` with `scopeType = shop`.
- If a scoped user filters by a shop outside their scope, list endpoints return an empty page.

## Endpoints

### GET `/api/orders/health`

No auth required.

Response:

```json
{
  "module": "order",
  "status": "ok"
}
```

### GET `/api/orders`

Query:

- `tab`: `ALL`, `NEW_ORDER`, `NO_COST_CENTER`, `NO_PSD`, `PAYMENT_PENDING`, `IN_PROGRESS`, `SHIPPED`, `DELIVERED`, `CANCELLED`, `OPEN_CASE`
- `search`: general text search across marketplace order id, buyer name/email, item SKU, and item title
- `orderId`: partial match against marketplace order id
- `shopId`: Mongo ObjectId
- `seller`: external account id
- `assignedStaffId`: Mongo ObjectId
- `status`: `IMPORTED`, `ON_HOLD`, `PROCESSING`, `PARTIALLY_SHIPPED`, `SHIPPED`, `CANCELLED`, `REFUNDED`, `FAILED`
- `salesChannelCode`: `AMAZON`, `ETSY`, `SHOPIFY`, `TIKTOK_SHOP`, `WALMART`, `CUSTOM`
- `marketplaceCode`: uppercase string, max 80 chars
- `dateFrom`, `dateTo`: ISO date, maps to `orderedAt`
- `shipByDateFrom`, `shipByDateTo`: ISO date
- `sort`: comma-separated fields, for example `-orderedAt,externalOrderId`
- `page`: default `1`
- `limit`: max `100`

Response:

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "660000000000000000000301",
        "shopId": "660000000000000000000201",
        "salesChannelCode": "AMAZON",
        "marketplaceCode": "AMAZON_US",
        "externalOrderId": "113-1234567-1234567",
        "orderedAt": "2026-06-01T00:00:00.000Z",
        "buyer": {},
        "itemsCount": 2,
        "totalAmount": 3530,
        "customerPaidAmount": 3530,
        "status": "IMPORTED",
        "externalAccountId": "SELLER-1",
        "assignedStaffId": null,
        "flags": {
          "missingCostCenter": true,
          "missingPsd": true,
          "awaitingPayment": false,
          "openCase": false,
          "delivered": false
        },
        "actions": ["VIEW"]
      }
    ],
    "pagination": {
      "total": 1,
      "page": 1,
      "limit": 20
    },
    "tabCounts": {
      "ALL": 1,
      "NEW_ORDER": 1,
      "NO_COST_CENTER": 1,
      "NO_PSD": 1,
      "PAYMENT_PENDING": 0,
      "IN_PROGRESS": 0,
      "SHIPPED": 0,
      "DELIVERED": 0,
      "CANCELLED": 0,
      "OPEN_CASE": 0
    }
  }
}
```

### GET `/api/orders/summary`

Returns tab counts for the current filter set without returning table rows. It accepts the same filter query fields as `GET /api/orders`; `page`, `limit`, and `sort` are ignored by the count logic.

Response:

```json
{
  "success": true,
  "data": {
    "tabCounts": {
      "ALL": 1,
      "NEW_ORDER": 1,
      "NO_COST_CENTER": 1,
      "NO_PSD": 1,
      "PAYMENT_PENDING": 0,
      "IN_PROGRESS": 0,
      "SHIPPED": 0,
      "DELIVERED": 0,
      "CANCELLED": 0,
      "OPEN_CASE": 0
    }
  }
}
```

### GET `/api/orders/workbench`

Returns the order list plus compact joined item context for the fulfillment workbench. It accepts the same query fields as `GET /api/orders`.

Each item may include:

- the current SKU and, when available, the recorded original SKU in the full workbench detail
- compact customization customer inputs
- selected mapping/vendor cost center
- production status, `scaleBy` (`employeeCode` and `name`), and `qcBy`
- `production.scaleWorkers` lists distinct employees credited on completed scale outputs
- shipment tracking summary

Tracking shape:

```json
{
  "tracking": {
    "shipmentId": "660000000000000000000901",
    "carrier": "USPS",
    "trackingNumber": "940011189922385",
    "trackingUrl": "https://tools.usps.com/go/TrackConfirmAction?tLabels=940011189922385",
    "status": "SHIPPED",
    "shippedAt": "2026-07-06T00:00:00.000Z",
    "deliveredAt": null,
    "note": "Vendor tracking"
  }
}
```

If no shipment exists for the item, `tracking` is `null`.

### GET `/api/orders/workbench/details`

Returns full workbench rows for a comma-separated `recordIds` list of 1 to 100 unique internal order IDs. It uses the workbench response shape and order read permissions. Orders outside the caller's scope and missing orders are omitted. The response has a single page.

### GET `/api/orders/:orderId`

Returns one order if the caller can read the order shop.

### GET `/api/orders/:orderId/expanded`

Returns one order plus its order items for row expansion. Each item includes the customization DTO when a payload exists; otherwise `customization` is `null`.

Response:

```json
{
  "success": true,
  "data": {
    "order": {
      "id": "660000000000000000000301",
      "shopId": "660000000000000000000201",
      "salesChannelCode": "AMAZON",
      "marketplaceCode": "AMAZON_US",
      "externalOrderId": "113-1234567-1234567",
      "status": "IMPORTED",
      "orderedAt": "2026-06-01T00:00:00.000Z",
      "shipByDate": "2026-06-05T00:00:00.000Z",
      "addressValidationStatus": "VALID"
    },
    "platform": {
      "channel": "AMAZON",
      "marketplace": "AMAZON_US",
      "sellerAccountId": "SELLER-1",
      "flags": {
        "isPrime": false,
        "isBusinessOrder": false,
        "isReplacementOrder": false,
        "isExchangeOrder": false,
        "isBuyerRequestedCancellation": false
      }
    },
    "buyer": {
      "name": "Buyer",
      "emailMasked": "buyer@marketplace.amazon.com"
    },
    "shipping": {
      "address": {
        "city": "Harrison",
        "stateOrProvinceCode": "TN",
        "postalCode": "37341-9581",
        "countryCode": "US"
      },
      "service": {
        "level": "Standard",
        "name": "Std US D2D Dom"
      }
    },
    "items": [
      {
        "item": {
          "id": "660000000000000000000401",
          "externalItemId": "item-1",
          "sku": "MUG-BLACK-11OZ",
          "asin": "B000TEST01",
          "title": "Custom Mug",
          "quantity": 1,
          "status": "CUSTOMIZATION_PARSED"
        },
        "platform": {
          "channel": "AMAZON",
          "asin": "B000TEST01",
          "externalListingId": null,
          "externalProductId": null,
          "externalVariantId": null,
          "flags": {
            "hasGiftMessage": false,
            "giftWrapType": null
          }
        },
        "pricing": {
          "currency": "USD",
          "itemPriceAmount": 2500,
          "taxAmount": 180,
          "shippingAmount": 850,
          "giftWrapAmount": 0,
          "discountAmount": 0,
          "customerPaidAmount": 3530,
          "baseCostAmount": null,
          "totalCostAmount": null
        },
        "customization": {
          "payloadId": "660000000000000000000501",
          "status": "PARSED",
          "needsReview": false,
          "errorCode": null,
          "errorMessage": null,
          "customerInputs": {},
          "imageAssets": [
            {
              "assetId": "660000000000000000000902",
              "secureUrl": "https://res.cloudinary.com/example/image/upload/front.jpg",
              "filename": "front.jpg",
              "mimeType": "image/jpeg",
              "size": 69071,
              "sha256": "..."
            }
          ],
          "failedImages": []
        }
      }
    ]
  }
}
```

### GET `/api/orders/:orderId/items`

Query:

- `status`: any order item status
- `page`: default `1`
- `limit`: max `100`

Common order item statuses:

- `NEW`
- `MAPPING_PENDING`
- `CUSTOMIZATION_PENDING`
- `CUSTOMIZATION_PARSED`
- `FULFILLMENT_PLANNING`
- `FULFILLMENT_READY`
- `NEED_PRODUCTION`
- `IN_PRODUCTION`
- `READY_TO_SEND_VENDOR`
- `SENT_TO_VENDOR`
- `TRACKING_PENDING`
- `SHIPPED`
- `FAILED`

Response item shape:

```json
{
  "id": "660000000000000000000401",
  "orderId": "660000000000000000000301",
  "shopId": "660000000000000000000201",
  "salesChannelCode": "AMAZON",
  "marketplaceCode": "AMAZON_US",
  "externalOrderId": "113-1234567-1234567",
  "externalItemId": "item-1",
  "asin": "B000TEST01",
  "sku": "MUG-BLACK-11OZ",
  "title": "Custom Mug",
  "quantity": 1,
  "variantRaw": {},
  "customizationRawSummary": {},
  "price": {},
  "status": "CUSTOMIZATION_PENDING",
  "importSources": ["AMAZON_EXTENSION_REPORT"],
  "externalData": {}
}
```

### GET `/api/orders/items/:orderItemId`

Returns one order item if the caller can read the item shop.

For customization review data, call `GET /api/customizations/order-items/:orderItemId`. Order item responses keep only `customizationRawSummary`; parsed customer inputs and Cloudinary images belong to the customization module.

Replacement visibility fields are returned on order/order-item DTOs where applicable:

- `replacementOfOrderId`
- `replacementOfOrderItemId`
- `replacementSequence`
- `replacementReason`
- `isReplacement`

Replacement orders are internal follow-up orders. They do not replace or mutate the marketplace `externalOrderId` on the original order.

### GET `/api/orders/customer-exceptions`

Returns a live CS queue derived from order, item, case, customization, and shipment state. No separate exception collection is stored in V1.

Query:

- `shopId`
- `caseType`: `REFUND`, `RETURN`, `REPLACEMENT`, `ADDRESS`, `CUSTOMIZATION`, `SHIPMENT`, `OTHER`
- `reason`
- `status`
- `dateFrom`, `dateTo`
- `page`, `limit`

Current reasons include:

- `ADDRESS_INVALID`
- `OPEN_CASE`
- `CUSTOMIZATION_NOT_READY`
- `SHIPMENT_EXCEPTION`
- `REPLACEMENT_PENDING`
- `CANCELLED_ITEM`
- `REFUND_RELATED`

### POST `/api/orders/items/:orderItemId/replacement`

Creates an internal replacement order and replacement order item linked to the original item.

Body:

```json
{
  "reason": "Wrong size",
  "quantity": 1
}
```

### POST `/api/orders/items/:orderItemId/cancel`

Cancels an order item through the order-owned item status transition service and appends `ORDER_ITEM_CANCELLED` to the timeline.

Body:

```json
{
  "reason": "Buyer requested cancellation"
}
```

Items in terminal states such as `SHIPPED`, `CANCELLED`, `REFUNDED`, or `FAILED` return `409 CONFLICT_ERROR`.

### POST `/api/orders/cases`

Creates an open operational case for an order. Creating a case sets the order's derived `caseStatus` to `OPEN`.

Body:

```json
{
  "orderId": "660000000000000000000301",
  "orderItemId": "660000000000000000000401",
  "caseType": "CUSTOMIZATION",
  "severity": "MEDIUM",
  "title": "Customer input needs review",
  "description": "The uploaded image is incomplete."
}
```

### POST `/api/orders/cases/:caseId/resolve`

Resolves an open order case. The order's derived `caseStatus` becomes `NONE` when no open cases remain.

Body:

```json
{
  "resolutionNote": "Customer supplied a valid replacement image."
}
```

### POST `/api/orders/cases/:caseId/cancel`

Cancels an open order case. The order's derived `caseStatus` becomes `NONE` when no open cases remain.

Body:

```json
{
  "cancelReason": "Case was created in error."
}
```

### POST `/api/orders/cases/:caseId/comments`

Adds a CS note/comment to an order case. Case detail returns `comments`; case list omits comments to keep list responses small.

Body:

```json
{
  "body": "Buyer confirmed replacement address."
}
```

### PATCH `/api/orders/:orderId/shipping-address`

Updates the shipping address embedded on the order. This resets `addressValidationStatus` to `NOT_CHECKED` and appends `SHIPPING_ADDRESS_UPDATED` to the order timeline.

Body:

```json
{
  "addressLine1": "102 Bluebonnet Cir",
  "addressLine2": null,
  "city": "Sunnyvale",
  "stateOrProvince": "TX",
  "postalCode": "75182-5007",
  "countryCode": "US"
}
```

### PATCH `/api/orders/:orderId/buyer`

Partially updates buyer display fields on the order.

Body:

```json
{
  "name": "Buyer Name",
  "emailMasked": "buyer@marketplace.amazon.com",
  "phoneMasked": "+1 555-0100",
  "externalBuyerId": "buyer-1"
}
```

### PATCH `/api/orders/:orderId/shipping-service`

Partially updates shipping service display fields.

Body:

```json
{
  "level": "Express",
  "name": "UPS Ground"
}
```

### PATCH `/api/orders/:orderId/assigned-staff`

Sets or clears the staff account assigned to an order.

Body:

```json
{
  "assignedStaffId": "660000000000000000000901"
}
```

Use `null` to clear the assignment.

### POST `/api/orders/:orderId/validate-address`

This operator action requests a fresh lookup from the configured provider (Smarty or USPS), even for a previously verified address. Valid US addresses are normalized on `shippingAddress`, and provider evidence is stored in `externalData.addressValidation`.

Reimports keep the complete `OVERRIDDEN` shipping address and manual approval, including when the marketplace sends a different address. They can still update other order fields. A changed marketplace address adds a review message to the order's `ORDER_REIMPORTED` timeline entry. Repeating the same report does not repeat the warning. Older orders without an import fingerprint use the previous validation input and saved address for comparison. Only an operator's address edit or fresh validation can replace the override. Automatic address checks skip these orders and do not reopen an Address Case.

For other orders, automatic imports keep an unchanged `VALID` address and reset verification when the delivery address changes. US addresses reuse results from the same provider for 180 days for `VALID` and 24 hours for `WARNING` or `INVALID`, measured from the provider check. Only a valid response can be reused by both its original and normalized address. Concurrent orders share the lookup and save their results separately. Provider failures are never cached.

### GET `/api/orders/items/:orderItemId/readiness`

Returns a checklist for whether the item can move to fulfillment-ready.

Checks:

- parent order address must be `VALID` or `OVERRIDDEN`
- customization must be ready, or not required
- no open import issue may exist for the same `externalOrderId + externalItemId`
- item status must not be terminal or failed

Response:

```json
{
  "success": true,
  "data": {
    "orderItemId": "660000000000000000000401",
    "orderId": "660000000000000000000301",
    "ready": false,
    "targetStatus": "FULFILLMENT_READY",
    "checks": {
      "address": { "ok": true, "status": "VALID" },
      "customization": { "ok": false, "status": "NOT_READY" },
      "blockingIssues": { "ok": false, "count": 1 },
      "itemStatus": { "ok": true, "status": "CUSTOMIZATION_PARSED" }
    },
    "blockingReasons": ["CUSTOMIZATION_MISMATCH"]
  }
}
```

### POST `/api/orders/items/:orderItemId/mark-fulfillment-ready`

Runs the readiness checklist. If it passes, updates the item to `FULFILLMENT_READY` and appends `FULFILLMENT_PLAN_READY` to the timeline.

If readiness fails, returns `409 CONFLICT_ERROR` with the checklist in error details. This endpoint does not create production tasks.

### GET `/api/orders/:orderId/timeline`

Query:

- `page`: default `1`
- `limit`: max `100`

Order and order item history show operator-requested mapping rechecks and fulfillment outcomes. Legacy mapping rechecks with no recorded actor are filtered before pagination and counting.

Timeline event types include:

- `ORDER_IMPORTED`
- `ORDER_REIMPORTED`
- `ORDER_STATUS_CHANGED`
- `SHIPPING_ADDRESS_UPDATED`
- `ADDRESS_VALIDATED`
- `ORDER_ITEM_IMPORTED`
- `CUSTOMIZATION_PAYLOAD_CREATED`
- `CUSTOMIZATION_PARSED`
- `CUSTOMIZATION_NEEDS_REVIEW`
- `MAPPING_PENDING`
- `FULFILLMENT_PLAN_BLOCKED`
- `FULFILLMENT_PLAN_READY`
- `FULFILLMENT_PLAN_RECHECKED`
- `PRODUCTION_MANUAL_FILE_CHECK_ADDED`
- `PRODUCTION_TASK_CREATED`
- `VENDOR_SUBMISSION_SENT`
- `TRACKING_AVAILABLE`
- `SHIPMENT_CONFIRMED`

Response item shape:

```json
{
  "id": "660000000000000000000501",
  "orderId": "660000000000000000000301",
  "orderItemId": null,
  "shopId": "660000000000000000000201",
  "salesChannelCode": "AMAZON",
  "marketplaceCode": "AMAZON_US",
  "eventType": "ORDER_IMPORTED",
  "message": "Order imported",
  "fromStatus": null,
  "toStatus": "IMPORTED",
  "source": "IMPORT",
  "actorId": null,
  "metadata": {},
  "createdAt": "2026-06-01T00:00:00.000Z"
}
```

`metadata.rawRecordId` and `metadata.rawRecordIds` are removed from API responses.
New `PRODUCTION_MANUAL_FILE_CHECK_ADDED` events carry the production slot code in `message`.

### GET `/api/orders/items/:orderItemId/timeline`

Returns timeline events for one order item.

## Public Port

Other modules must import only:

```js
const orderPublic = require('../order/public');
```

Available functions:

- `importExternalOrder(externalOrderDto)`
- `findById(orderId)`
- `findItemById(orderItemId)`
- `appendTimeline(payload)`
- `validateAddress(orderId)`
- `updateShippingAddress(orderId, patch, authContext)`
- `listTimelineByOrder(orderId, query)`
- `listTimelineByOrderItem(orderItemId, query)`

## Postman

Use:

```text
docs/order/postman/LNG_Web_BE_Order_Customization.postman_collection.json
```

Run `Auth - Login` first, then run order requests.


## Auto Case

The order workbench advertises `caseFiltersSupported: true`. Each order can have multiple open cases. Use `caseStatus` to show the queue, and `hasBlockingCase`, `hasOrderLevelBlock` and `blockingOrderItemIds` to determine fulfillment eligibility. A legacy OPEN without summary metadata remains blocking. Detail and list include scoped actions, `evidenceAt` and vendor context when available. See [the Auto Case contract](2026-12-15-auto-case-design.md).

`GET /api/orders/cases` accepts `source`, `blocking`, `vendorId`, `reasonCode`, `minAgeHours` and `shipByOverdue` alongside the existing pagination and shop filters. The response contains `items`, `total`, `page` and `limit`. Seller visibility and vendor filters apply before counting and pagination. Commenting requires order write access. Creating, editing, resolving and cancelling cases require both `ORDERS:WRITE` and `ORDERS:CASE_MANAGE` for the target shop.

For `RETRY_VENDOR`, require explicit confirmation and a reason before posting `{ "reason": "...", "resend": true }` to `/api/vendor-submissions/:vendorSubmissionId/retry`. The server rechecks the submission and all unrelated blockers. `REVIEW_VENDOR` indicates an ambiguous receipt and must never trigger a resend. `REMAP` uses manual product and cost center selection for the case item. Applying a new selection resumes the normal production workflow.
