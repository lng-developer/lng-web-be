# Workbench projection storage compaction

The projection stores the inputs used by the Workbench response, stage filters, sales aggregation and direct listing and PSD updates. Source collections retain their full records. Pack details independently per item and group so a tracking update can coexist with a production or fulfillment update.

## Pilot

Use an isolated database. Compare list and expanded rows, vendor and stage filters, pagination, prices, and file and PSD references. Exercise concurrent item updates and verify the rewrite reports a conflict if a projection changes during migration.

```sh
node tools/scripts/maintenance/rewriteSnapshotStorage.js --collection=orderworkbenchprojections --mode=compact
node tools/scripts/maintenance/rewriteSnapshotStorage.js --collection=orderworkbenchprojections --mode=compact --limit=20 --apply=<isolated-database>
```

Take a backup of the projection before applying to a shared environment. Deploy readers on every API and worker before enabling `ORDER_WORKBENCH_COMPACT_WRITE=true`. Keep the flag off during the isolated migration pilot. Compare the BSON data size and document count before and after, then repeat the dry run to check for remaining candidates.

## Restore

Disable `ORDER_WORKBENCH_COMPACT_WRITE` on every process before restoring. Restore exact historical projection documents from the pre-migration backup or rebuild them from source with compact writes disabled. The existing `--mode=inline` command also requires disabling `ORDER_WORKBENCH_PACKED_WRITE`. It expands packed details but cannot restore omitted fields. Keep a compatible reader deployed until packed tracking groups have been expanded or rebuilt.
