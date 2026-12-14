# Background process cutover

The original combined PM2 profile in `ecosystem.config.js` runs the API, worker and scheduler together. The split profile starts one API per active slot and a single worker and scheduler. Each process sends its ready signal after its dependencies connect and its assigned services start.

To rehearse locally, use a disposable MongoDB replica set and a dedicated Redis database. Start separate terminals with `RUNTIME_ROLE=api` and `npm start`, `npm run start:worker`, and `npm run start:scheduler` using the flags below. Restart the worker and interrupt Redis while observing HTTP health, queue enqueue latency, worker reconnects, and recovery of saved requests.

## Before approval

- Compare API p95, MongoDB latency, queue age, tracking age, retries and vendor throttling against the [combined baseline](background-flow-baseline.md). Measure an import burst with comparable work.
- Validate durable paths before splitting. Confirm vendor limits, Redis persistence and capacity, MongoDB capacity for four pools of up to 20 connections, and the [durability and recovery gates](superpowers/plans/2026-11-23-background-flow-optimization.md).
- In the separately approved deployment, run `npm run indexes:background-flow` on the exact release with the target database settings before enabling flags. The command creates the durable request and vendor poll indexes and the finance guard collection. It can be rerun.
- The split profile requires `REDIS_ENABLED=true`, `MAPPING_DURABLE_SIDE_EFFECTS_ENABLED=true`, `FINANCE_DURABLE_RECALCULATION_ENABLED=true` and `VENDOR_TRACKING_QUEUE_ENABLED=true` in the shared deployment environment. The three processes must use the same MongoDB database, Redis namespace and queue configuration.

Keep one scheduler and one worker process initially. Worker capacity per queue is per-process concurrency multiplied by process count.

| Queue | Initial local concurrency per process |
| --- | ---: |
| External order import | 1 |
| Customization assets | 3 |
| Etsy listing images | 2 |
| Post-import mapping | 3 |
| Fulfillment side effects | 5 |
| Finance snapshot | 3 |
| Finance import | 2 |
| Order recheck | 2 |
| Vendor tracking | 2 |

Tracking also enforces shared vendor and credential limits. Account for any independently managed import workers before sizing the split worker. Keep existing domain locks in place and verify no independently launched process duplicates the queues above.

## Production rollout

The main workflow now runs `tools/scripts/deploy/production.sh` as root. It locks the release path, requires the current main SHA and prepares a separate checkout under `/srv/lng-web-be-live/releases`. The original `/srv/lng-web-be` remains the Git mirror and source of the shared environment and storage. After migration, use `/srv/lng-web-be-live/current` for live commands. Its directory name starts with the deployed SHA.

- The existing host must have a local Nginx upstream called `lng_web_backend`, the original site file and the combined app on port 3000 or a managed split release. Unknown PM2 layouts stop the deployment.
- The first rollout enables the three durable queues for every split role. Check that pending jobs are safe to resume. Redis must have AOF enabled with the noeviction policy. The first migration checks for active BullMQ jobs. This check is a snapshot, so schedule it outside long imports.
- Keep database, queue and request formats compatible across consecutive releases. The two HTTP versions briefly share data. Account for up to four MongoDB pools during an upgrade.
- The inactive API starts on loopback, alternating between 3001 (green) and 3000 (blue). Verify its ready PID, mapping health and Socket.IO handshake before switching Nginx. The previous fixed-port socket fallback is removed from routing because it always forwards to port 3000.
- The deployment waits for the new slot header through Nginx. Only then does it stop the old scheduler and worker, or the initial combined process. One worker and one scheduler start on the candidate. Existing API requests drain during the stability checks. Long-lived sockets may reconnect. PM2 saves the new state after verification.
- Test the switch and failure paths on a Linux test host with Bash, PM2, Node, Nginx, ss and curl via `bash tools/scripts/deploy/test-blue-green.sh`. The test uses a temporary PM2 home, a private Nginx configuration and simulated backends on loopback ports 24371–24373.

## Recovery

A failed candidate check leaves the old route in place. A failed activation restarts the prior roles as needed, restores both Nginx files and switches the current symlink back. Keep the Redis and MongoDB queues intact. On the first rollback after traffic moved, the combined process retains durable consumers for work accepted by the candidate.

Check `pm2 list`, the live symlink, the slot header on `/health`, `/api/mapping/health`, Socket.IO and vendor queue age. After an interrupted deployment, compare these with the saved site and upstream in the candidate directory before retrying. If a regression appears after a successful deployment, release a revert through develop and main. Do not start a second scheduler to recover a backlog.
