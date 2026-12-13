# BurgerPrints shipping-rate storage

The vendor repository stores equivalent shipping arrays once and resolves their IDs for existing API and costing callers. Each historical cost version keeps its original effective dates and its own immutable shipping table. An absent historical table still uses the domestic fallback from that version.

## Rollout

Deploy the compatible backend to every API and worker using the target database. Writes stay inline by default. Once all readers on that database support both formats, set `VENDOR_SHARED_SHIPPING_RATE_WRITES=true` on the new backend processes. Run the dry run with that deployment's app environment selected.

```sh
node src/modules/vendor/scripts/migrateBurgerprintsShippingRateTables.js
```

Confirm the database printed by the command, then apply on the intended environment.

```sh
node src/modules/vendor/scripts/migrateBurgerprintsShippingRateTables.js --apply --database <database-name>
```

Re-run the dry run and verify zero remaining candidates. A concurrent price write can leave candidates for a retry. Compare current and historical quotes in the target environment.

## Rollback

Disable `VENDOR_SHARED_SHIPPING_RATE_WRITES` on every writer and apply the environment change before a rollback to a backend revision that predates shipping table references. Restore inline arrays before starting that revision. This includes reference-based variants cloned to another vendor.

```sh
node src/modules/vendor/scripts/migrateBurgerprintsShippingRateTables.js --restore-inline --apply --database <database-name>
node src/modules/vendor/scripts/migrateBurgerprintsShippingRateTables.js --restore-inline
```

Verify zero remaining references before restarting the older revision.
