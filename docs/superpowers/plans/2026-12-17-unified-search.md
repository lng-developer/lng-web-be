# Unified search implementation plan

**Goal** Find historical records by a single term or by a pasted set, with the same scope in tables, totals and exports.

**Stack** Express, Joi, Mongoose, React, Ant Design and TanStack Query.

**Approved design** Searching suspends the calendar range. Picking dates explicitly reapplies them. Clearing restores the selection. Shop, account, seller and status constraints stay in force. Accept up to 1,000 exact values for order ID, SKU, ASIN, listing ID, tracking, customer or vendor reference. Deduplicate pasted rows and offer to copy unmatched values.

## Execution

- [x] Test invalid bodies, deduplication, zero matches, mixed item and order scope and route permissions. Implement shared request validation in src/shared/utils/batchSearch.js. POST the batch body to the corresponding list, count or export path with /_search appended. Keep ordinary filters in the query.
- [x] Exercise both order read paths and the New Order cutoff. Implement scoped queries and order public reference resolution. Verify unrelated items in the same order do not match.
- [x] Apply scoped references to production, shipments, vendor submissions, fulfillment, finance and applicable design/report screens. Calculate batchMatched independently of pagination.
- [x] Test multiline paste, edits, clearing and calendar override. Integrate reusable frontend controls, translations and the shared API client in lng-web-fe.
- [x] Run focused tests, architecture, type checks and build. Check local services with production settings, disable background work and keep smoke requests read only. Open review PRs without merging.

## Review focus

Verify replacement suffixes, unlinked rows, silent date defaults, stale results after changing filters, and hidden data in unmatched counts.
