# LNG Web Backend

Backend API for the LNG enterprise Print-on-Demand FBM system.

## Stack

- Node.js, Express, CommonJS
- MongoDB with Mongoose
- Redis with ioredis
- BullMQ workers
- Joi validation
- Jest tests
- k6 load checks

## Local Setup

Install dependencies:

```bash
npm install
```

Create local env:

```bash
copy .env.example .env
```

Start local services:

```bash
docker compose up -d
```

Run the API:

```bash
npm run dev
```

Health checks:

```text
GET /health
GET /api/integration/health
GET /api/mapping/health
```

## MongoDB connection pools

Each runtime uses the existing Mongoose client. These limits apply to each MongoDB server in the replica set.

| Runtime | Minimum | Maximum | Idle timeout |
| --- | ---: | ---: | ---: |
| Production API | 1 | 20 | 300 s |
| Production worker or combined | 0 | 20 | 120 s |
| Production scheduler | 0 | 10 | 60 s |
| Development | 0 | 5 | 60 s |

The driver opens up to two connections concurrently per pool (`maxConnecting`). Each API slot has its own client, so blue-green deployments briefly keep two sets of pools. Driver monitoring sockets are separate.

For split processes, set `MONGODB_<ROLE>_MIN_POOL_SIZE`, `MONGODB_<ROLE>_MAX_POOL_SIZE` or `MONGODB_<ROLE>_MAX_IDLE_TIME_MS` with `API`, `WORKER` or `SCHEDULER` as the role. Role settings take priority over shared `MONGODB_MAX_POOL_SIZE` and `MONGODB_MAX_IDLE_TIME_MS`, then the defaults above. A zero idle timeout disables idle eviction. The minimum cannot exceed the effective maximum.

To restore the previous API defaults, set `MONGODB_API_MIN_POOL_SIZE=0` and `MONGODB_API_MAX_IDLE_TIME_MS=120000` for the next API startup. When running a local API with production settings, use a minimum of 0, maximum of 5 and idle timeout of 60000 ms in that process only.

Every 60 seconds each runtime logs `mongo_pool_metrics` with its role and PID. Set `MONGODB_POOL_METRICS_ENABLED=false` to disable it independently of HTTP metrics. One-off scripts do not start the monitor.

- `open`, `inUse` and `idle` count ready application connections across servers at the end of the minute. Driver monitoring sockets are excluded.
- `peakInUsePerServer` and `peakPoolPct` use the busiest single pool in that minute. A peak of 75% triggers a warning and 90% triggers an error.
- `createdPerMinute` counts connection attempts. `checkouts` and `checkoutP95Ms` cover successful checkouts. A P95 of 50 ms triggers a warning and 200 ms triggers an error. P95 is null when there are no checkouts.
- `checkoutFailures` triggers a warning for one affected minute and an error for consecutive affected minutes.

Compare peak and quiet periods over 48–72 hours. Watch connection creation, API P95 and job duration at comparable traffic. Revert the limits if checkout failures appear or latency rises by more than 10%. Monitor cluster-wide connection limits separately in Atlas, with suggested warning and critical thresholds of 60% and 80%.

## Redis reference cache

The API, worker and scheduler reuse the existing Redis connection when `REDIS_ENABLED` and `REFERENCE_CACHE_ENABLED` are true. Set `REFERENCE_CACHE_ENABLED=false` on all runtimes to disable reference caching without disabling BullMQ.

| Cached data | Maximum TTL | Reads that stay live |
| --- | ---: | --- |
| Tracking schedule enabled flag, interval and batch size | 60 s | Run timestamps, provider monitoring and tracking state |
| Vendor list, selector and detail without custom metadata | 5 min | Credentials, integration settings, dispatch, prices for fulfillment and stock checks |
| Product group and template lists, catalog options and per-listing variant views | 10 min | Shop access, assignment checks, template validation and production decisions |

The cache stores display DTOs after access checks. Listing options always fetch permitted shops separately. Each variant read checks listing access first and includes the shop, listing and fallback PSD in its key.

Service writes invalidate the affected group across processes. Old entries expire automatically. Simultaneous misses for the same key share one database read per process. Redis operations time out individually after 200 ms. A cache failure falls back to MongoDB. If invalidation fails or a script writes directly to MongoDB, a cached view can remain stale until its TTL expires. Watch for `reference_cache_invalidation_failed` and `reference_cache_fill_failed` in runtime logs.

Each runtime logs `reference_cache_metrics` once per minute for caches with reads in that window. Hit rate is hits divided by hits, misses and Redis-unavailable fallbacks combined. Aggregate counts across runtime processes before calculating the overall percentage. The scheduler (or combined runtime) also logs `redis_cache_metrics` with server-wide used, peak and maximum memory and the number of reference-cache keys in the configured Redis database, including version keys. A null memory percentage indicates no configured Redis memory limit or unavailable usage. A null key count indicates an incomplete bounded SCAN. Other Redis keys are excluded from the count.

The administrator Monitoring health page reads `GET /api/system/runtime-metrics` every minute. MongoDB, cache and Redis snapshots expire after 180 seconds. The scheduler also samples BullMQ queue counts using read-only Redis commands. Completed and failed counts reflect the jobs retained in Redis. Missing samples mean telemetry is unavailable, and do not prove a process has stopped. Runtime metrics require a global ADMIN or SUPER_ADMIN role.

The responding API selects its own blue/green slot. Each role publishes a heartbeat independently of reference caching. Samples from another PID are discarded. A delayed or missing heartbeat is a telemetry warning, not a process diagnosis. The cache hit rate uses only the current minute of samples.

Queue totals are retained Redis records. Failed in 24h counts retained failures by finish time. Overdue counts delayed jobs whose due time has arrived. Active age uses the oldest processedOn. Missing locks are checked separately from distinct jobs with stalled events in the last minute. Sampling is read-only (Redis 7+ EVAL_RO), capped at 128 active jobs and 2,048 events per queue. Unavailable or over-budget measurements are shown as unknown.

## First Admin

Seed baseline RBAC and the bootstrap admin:

```bash
npm run seed:auth
```

Equivalent separate steps:

```bash
npm run seed:rbac
npm run seed:admin
```

`seed:rbac` creates baseline permissions and roles. `seed:admin` creates or repairs the bootstrap admin account from `.env`.

## Repository Layout

```text
src/
  app.js
  server.js
  modules/              runtime business modules
  shared/               technical utilities only
  middlewares/          Express middleware

tests/                  all Jest and k6 tests
tools/                  cross-module scripts and operational tooling
docs/                   architecture, API, runbook, and policy docs
observability/          local metrics stack config
storage/                local runtime storage, ignored where needed
```

Important policy:

- Runtime module code lives in `src/modules/<module>/`.
- Module-owned scripts stay in `src/modules/<module>/scripts/`.
- Cross-module tooling goes in `tools/`.
- Tests go in `tests/`.
- Do not add new root scratch files, `src/test`, or `src/scripts`.

See `docs/repo-folder-policy.md`.

## Modules

Current module set:

```text
audit
auth
catalog
customization
design
finance
hr
integration
mapping
media
notification
order
organization
production
report
shipment
shop
vendor
vendorSubmission
workScore
```

This is a strict modular monolith. Cross-module runtime access must go through the target module's `public.js`.

Allowed:

```js
const orderPublic = require('../../order/public');
```

Avoid:

```js
const Order = require('../../order/models/order.model');
```

## Useful Commands

For a focused regression, run `npm test -- --runTestsByPath path/to/file.test.js`. For module work, choose one of these examples.

```bash
npm run test:modules -- finance
npm run test:modules -- shipment integration
npm run test:modules -- integration --listTests
```

Use exact folder names from `src/modules`. This includes tests under both `tests/<module>/` and `src/modules/<module>/`. Add relevant consumer or end-to-end suites for changes across boundaries. See [test selection](AGENTS.md#testing-and-verification).

Use `npm run test:changed -- path/to/source.js` to investigate transitive dependencies. Use `npm run test:full` for an explicit full run.

Investigate a suite that leaves handles open; do not use `--forceExit` as a permanent workaround:

```bash
npm run test:open-handles -- tests/finance/financeSnapshot.audit.persistence.test.js
```

Run architecture boundary tests:

```bash
npm run test:architecture -- --runInBand
```

Run focused suites:

```bash
npm run test:auth -- --runInBand
npm run test:organization -- --runInBand
npm run test:shop -- --runInBand
npm run test:shared -- --runInBand
npx jest tests/integration --runInBand
npx jest tests/mapping --runInBand
```

Run API contract checks:

```bash
npm run api:contracts:check
```

Run k6 load checks when k6 is installed:

```bash
npm run load:smoke
npm run load:expected
```

## Demo Seeds

Full local demo seed:

```bash
npm run seed:demo:full
```

Analytics demo data requires explicit opt-in:

```bash
ALLOW_ANALYTICS_DEMO_SEED=true npm run seed:analytics:demo
```

Reset and recreate only analytics demo records:

```bash
ALLOW_ANALYTICS_DEMO_SEED=true npm run seed:analytics:demo -- --reset
```

Do not run seed, migration, cleanup, or index apply commands against production without checking `.env` first.

## Workers

Run workers separately when needed:

```bash
npm run worker:sql-attendance
npm run worker:hr-announcements
npm run worker:payroll-email
```

## Operational Tools

Cross-module scripts are under `tools/` and exposed through npm scripts where useful:

```bash
npm run audit:mongo-indexes
npm run audit:mongo-fields
npm run indexes:reduce
npm run indexes:reconcile:batch2
npm run benchmark:uploads
```

Module-specific maintenance stays with the module, for example:

```bash
npm run backfill:mapping-plans
npm run backfill:listing-variants
npm run indexes:shipments
```

## API Docs

Start with:

```text
docs/
docs/auth/AUTH_RBAC_API.md
docs/mapping/MAPPING_MODULE_GUIDE.md
docs/integration/INTEGRATION_MODULE_GUIDE.md
docs/vendorSubmission/VENDOR_SUBMISSION_MODULE_GUIDE.md
```

Postman/API inventory tooling lives in `tools/api-contract/`.

## Team Workflow

- Read `AGENTS.md` before architecture-sensitive backend changes.
- Read `CONTRIBUTING.md` before branching, committing, or opening PRs.
- Never commit `.env`, credentials, tokens, local storage, generated caches, or tool state.
- Run the narrowest meaningful test first, then broaden when shared behavior changes.
