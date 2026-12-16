# Manual vendor tracking implementation plan

> **For agentic workers:** Use superpowers:subagent-driven-development for the independent backend handoff, shipment and frontend tasks.

**Goal** Record external handoffs and review labels or dispatch dates individually and in batches.
**Architecture** Use vendorSubmission for handoff, shipment for matching and guarded writes, and Fulfillment for operator input. Reuse existing marketplace normalization.
**Tech Stack** Express, Mongoose, Joi, Jest, React, Ant Design, Vitest.
**Spec** [HTTP contract and behavior](../../shipment/SHIPMENT_API.md#manual-vendor-tracking)

## Global constraints
Use existing public ports, shop permissions, conditional writes, and dependencies. No real vendor calls or DB changes.

## Review focus
- Label-only save stays pending. Confirmed dispatch retains the Pacific calendar date.
- Recheck eligibility on each write to guard stale previews, cancellations and marketplace uploads.
- Ambiguous identifiers require item selection. Duplicates and already tracked rows are blocked.
- Credentials, hidden shops and seller items never appear in the preview.
- Bound file extraction and reject imprecise tracking numbers.

## Task 1. Vendor handoff and Fulfillment eligibility
- [x] Test manual vs API assignment, READY handoff, retry and vendor order ID propagation in tests/vendorSubmission and tests/fulfillment. Observe failing Jest cases.
- [x] Extend vendorSubmission.service.js markSubmitted and its controller/validator. Enrich fulfillmentOrder.service.js for both read sources with manual flag and SKU.
- [x] Run npm test -- --silent tests/vendorSubmission tests/fulfillment and inspect diff.

## Task 2. Shipment entry, validation and matching
- [x] Write failing tests in tests/shipment for the five review cases including XLSX and stale updates.
- [x] Implement routes, controller, schemas, manual tracking service, scoped repository, table DTO and guarded updateTracking in src/modules/shipment per spec.
- [x] Run npm test -- --silent tests/shipment and architecture checks. Review the transaction guard and marketplace date contract.

## Task 3. Fulfillment controls and file preview
- [x] Write failing Vitest cases under src/test/portal/fulfillment for individual and batch behavior, dates and precision.
- [x] Connect FulfillmentWorkbenchPage.tsx to typed manual tracking API and dialogs, export scoped pending rows, bilingual labels and guarded edits.
- [x] Run affected UI/unit suites, lint, typecheck and build. Review both diffs, commit by scope and open draft PRs into develop.
