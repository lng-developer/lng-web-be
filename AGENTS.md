# AI Agent Instructions - Enterprise POD FBM Backend

Use this file as the durable operating guide for Codex and other AI agents working in this repository.

## Project Purpose

This repository is the backend for an enterprise Print-on-Demand FBM system. It is API-first and supports marketplace ingestion, normalized orders, customization handoff, production workflow, vendor submission, shipment tracking, finance, reporting, audit, shop management, and auth/RBAC.

## Stack

- Node.js, Express.js, CommonJS
- MongoDB through Mongoose
- Redis through ioredis
- BullMQ for background work
- Joi validation
- Jest tests

## Current Modules

Modules live under `src/modules/`:

- `audit`: immutable activity and lifecycle evidence
- `auth`: authentication, accounts, RBAC, scoped access, public auth ports
- `catalog`: product, variant, listing, and template metadata
- `finance`: cost, revenue, settlement, reconciliation, and reports
- `integration`: external platform adapters, webhook/import entrypoints, and import orchestration
- `mapping`: SKU/product/listing/vendor mapping rules
- `media`: design files, generated assets, and image references
- `order`: normalized order and order item lifecycle
- `organization`: departments, teams, and team memberships
- `production`: internal POD production workflow
- `report`: operational and financial read models
- `shipment`: tracking, carrier state, and FBM shipment lifecycle
- `shop`: internal business shop/store aggregate root
- `vendor`: vendor master data, capabilities, SLA, and routing metadata
- `vendorSubmission`: vendor-facing submission payloads and submission state

## Hard Architecture Rules

- This is a strict modular monolith.
- Cross-module communication must go through the target module's `public.js`.
- Never import another module's internal `controllers`, `services`, `repositories`, `models`, `routes`, `dtos`, or `validators`.
- Controllers own HTTP parsing, validation, route permissions, and response status only.
- Services own business rules, orchestration, idempotency, and cross-module public-port calls.
- Repositories own Mongoose queries.
- Models define schema only.
- DTOs shape all API responses. Do not leak raw Mongo documents.
- Read-only Mongoose queries must use `.lean()`.
- Business modules may import technical utilities from `src/shared/`, such as `AppError`, constants, pagination, logger, crypto, and generic helpers.
- `src/shared/` is technical-only. It must not import from `src/modules/` and must not contain domain models or business rules.

Allowed cross-module call:

```js
const orderPort = require('../../order/public');
```

Forbidden cross-module call:

```js
const Order = require('../../order/models/order.model');
```

## Order Import Rules

- The system does not use Amazon SP-API.
- Do not add SP-API clients, credentials, cursors, tokens, polling, report APIs, or SP-API terminology.
- Supported order import sources are:
  - `AMAZON_EXTENSION_REPORT`
  - `MANUAL_EXCEL`
- `shop` is already implemented as an internal business shop/store aggregate root.
- `shop` must not be modeled as a marketplace account, Amazon account, external store account, or platform connection.
- `shop` must not own platform credentials, external account IDs, marketplace IDs, tokens, sync cursors, or integration state.
- Do not modify `shop.model.js` unless the task explicitly requires a shop schema change.
- Do not create `ShopMember`. Shop access uses Auth scoped RBAC.
- `externalOrderImport` belongs under `src/modules/integration/externalOrderImport`.
- `externalOrderImport` must not create `Order` or `OrderItem` documents directly.
- Imported order data must normalize into an `ExternalOrderDTO` and call `order.public.importExternalOrder()`.
- Customization data must be handed off through `customization.public.createPendingPayload()`, not deeply parsed inside `integration`.

## Customization Boundary

- The `customization` module owns raw customization payloads, parsed customization data, customization asset references, retry metadata, and manual review status.
- Do not place vendor selection, production task creation, catalog mapping, or shipment logic inside `customization`.
- Import pipelines should create or update customization payloads through `customization.public.createPendingPayload()`.

## Auth And Shop Access

- Auth scoped RBAC is the source of truth for shop access.
- Use `AccessAssignment` plus `ScopedRolePermission` for scoped permissions.
- Do not reintroduce legacy `DepartmentRolePermission`.
- Do not create module-specific membership tables for shop access.

## API And Error Handling

- Wrap async controllers with `asyncHandler`.
- Use `AppError` for expected operational errors.
- Use stable error codes from `src/shared/constants/errorCodes.js` when applicable.
- Let errors flow to global error middleware.
- Use `src/shared/utils/logger.js`; do not add raw `console.log` in production code.
- Public APIs should include route, controller, validator, service, repository, DTO, and tests when behavior is implemented.

## Testing And Verification

Choose the smallest check that covers the change. These are alternatives. Do not run every command on the list.

- For one behavior, run its regression test with `npm test -- --runTestsByPath path/to/file.test.js`. Check edited JavaScript with `node --check path/to/file.js`.
- For a module, use `npm run test:modules -- finance`. For multiple modules, pass their exact folder names, for example `npm run test:modules -- shipment integration`. This covers both `tests/<module>/` and tests inside `src/modules/<module>/`. Use `--listTests` to inspect the selection. An empty selection is not a pass.
- For public ports, schemas, authorization or shared state transitions, include affected consumers and the relevant architecture, permission, persistence or end-to-end tests. Use `npm run test:architecture -- --runInBand` for module boundaries.
- For shared runtime or configuration changes, verify the impacted flows and startup as appropriate. Use `npm run test:full` locally only for a requested full run or a broad risk that focused tests and CI cannot cover. Explain why before starting it.
- Skip unrelated modules, Postman generation, API documentation checks, demo seeds, maintenance tools, diagnostics, benchmarks and load tests unless the task changes them or directly depends on them. For documentation only, review the diff and links. For tooling only, run the relevant tool checks.
- Follow [the CI guide](.github/CI.md) for releases. When the final revision has green required checks and a matching artifact, proceed with the authorized merge. Do not rerun all Jest suites locally as another gate. Report any unrelated failures separately.
- Report what ran, the result and any material gaps. Do not claim a full run from focused tests.

## Data And Seeds

- Do not run destructive DB commands without explicit user confirmation.
- Before deleting, migrating, or seeding data, identify the database from `.env` and report the target database name.
- Seed scripts must be idempotent and use stable identifiers where practical.
- Never commit `.env`, secrets, credentials, API keys, tokens, or private connection strings.

## Git & PR Lifecycle Rules

- Use a draft PR for work in progress and follow [.github/CI.md](.github/CI.md) for targeted checks, partial reruns, and the full gate on the final PR revision.
- Follow `CONTRIBUTING.md` when present.
- Do not commit directly to `main` or `develop` unless the user explicitly asks for that exact action.
- **NEVER automatically merge a Pull Request into `develop` or `main`** without explicit user confirmation/testing. Always create a branch, push, open the PR, provide the PR link, and wait for the user to review and test.
- **Strict Commit Standards**:
  - Follow Conventional Commits format: `<type>(<scope>): <description>` (e.g., `feat(order): add item summary`, `fix(production): handle null assignee`, `test(api-contract): update postman collections`).
  - Always inspect `git diff` and `git status` before staging and committing.
  - Stage only files related to the task. Never commit `.env`, secrets, private keys, tokens, or unrelated dirty worktree files.
  - Do not revert user changes or unrelated work without explicit request.
- **Mandatory Code Push Workflow** (triggered when the user requests to "push code" / "đẩy code lên"):
  1. **Stash uncommitted changes**: Run `git stash` to temporarily save uncommitted changes if present.
  2. **Pull latest develop & Resolve conflicts**:
     - Pull the latest commits from `origin/develop` into the current branch (`git pull origin develop` or merge).
     - If merge conflicts arise: resolve all conflicts thoroughly, verify with `git diff --check`, restore stash (`git stash pop` if stashed), and commit cleanly following **Strict Commit Standards**.
  3. **Local CI/CD Verification**:
     - Run full local quality gates before pushing: syntax check (`node -c`), Postman API contracts (`npm run api:contracts:check` or related contract tests), and affected unit test suites. Ensure 100% passed.
  4. **Push current branch**: Push the updated branch to remote (`git push origin <current-branch>`).
  5. **Checkout develop**: Switch to the `develop` branch (`git checkout develop`).
  6. **Create PR & Verify CI/CD**:
     - Open a Pull Request from the current branch into `develop` using `gh pr create`.
     - Provide the PR link to the user / leader for review.
     - Monitor GitHub Actions CI/CD pipeline (`gh pr checks` or `gh run view`) to ensure all checks pass cleanly before handoff.
- **Hotfix & Release Flow**:
  - Feature work and regular bug fixes target `develop` via PR. Normal releases promote `develop` to `main`.
  - For an independent production hotfix, branch from `main` as `hotfix/<name>`, follow [.github/CI.md](.github/CI.md), and open a PR into `main`. Backport the fix to `develop` via PR after release.
  - CI test suites gate PRs; deploy to VPS deploys the verified commit SHA without duplicate test runs.

## What Not To Do

- Do not merge PRs into develop or main autonomously without user confirmation/testing.
- Do not add SP-API integration.
- Do not bypass public ports between modules.
- Do not query Mongoose directly from controllers or services.
- Do not put business rules in `src/shared/`.
- Do not leak raw MongoDB documents in responses.
- Do not add approval-heavy or placeholder scaffolds unless explicitly asked.
- Do not broaden a task into unrelated refactors.

## Autonomous Tooling & Workflow Protocols

Agents operating on this repository must automatically adopt the following integrated workflows on every user request without requiring explicit prompt activation:

1. **Architecture & Cross-Module Impact (CodeGraph MCP):**
   - Automatically use `codegraph_explore` MCP tool for symbol lookup, inter-module call graphs, and blast-radius analysis before touching public ports or schema definitions.
   - Respect strict modular monolith boundaries verified via graph dependencies.

2. **Anti-Bloat & YAGNI (Ponytail):**
   - Implement the minimal, clean backend solution without over-engineering or speculative abstractions.
   - Reuse existing utilities in `src/shared/` and target module public ports. Never add unnecessary npm dependencies.

3. **Engineering Rigor & Verification (Superpowers):**
   - **Systematic Debugging:** Inspect logs and trace failure points to the root cause before editing code.
   - **Strict Verification:** Follow [Testing and Verification](#testing-and-verification) and verify the affected behavior before declaring work complete.

## Agent skills

### Domain docs

This is a single-context repository. See `docs/agents/domain.md`.
