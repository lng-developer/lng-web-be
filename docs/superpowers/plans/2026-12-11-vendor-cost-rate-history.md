# Vendor cost rate history compression

Keep current cost fields and shared shipping tables in their existing format. Pack only the complete `costRateHistory` array into BSON. Readers decode it before resolving shipping tables so effective dates, fallback fees and historical quotes keep their existing behavior.

1. Cover mixed reads, new writes, price updates, shipping sync and rollback in the vendor persistence tests.
2. Decode in the vendor repository and pack new or replacement histories when `VENDOR_COST_RATE_HISTORY_PACKED_WRITE=true`. Leave the switch off until every API and worker on the database supports both formats.
3. Run the checks below against an isolated dev database. Compare current and historical quotes and record document counts and BSON size before and after.

## Migration

Run a dry run with the target app environment selected.

```sh
node src/modules/vendor/scripts/rewriteVendorCostRateHistory.js
```

After confirming the database, take a backup, enable packed writes on compatible processes and migrate in the deployed backend.

```sh
node src/modules/vendor/scripts/rewriteVendorCostRateHistory.js --apply lng_web_be
```

The rewrite checks the current document revision and original history before updating, so a concurrent change is reported as a conflict. Re-run the dry run after the migration.

## Rollback

Disable packed writes on every process, then restore the original arrays on the compatible backend. Confirm the inline dry run reports zero candidates before deploying older code or running a shipping table rollback.

```sh
node src/modules/vendor/scripts/rewriteVendorCostRateHistory.js --restore-inline --apply lng_web_be
node src/modules/vendor/scripts/rewriteVendorCostRateHistory.js --restore-inline
```
