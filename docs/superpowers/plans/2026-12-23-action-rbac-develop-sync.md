# Action RBAC Milestone 1 (`develop` Sync & Safe Merge) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sync both BE (`EC/action-rbac-local`) and FE (`origin/EC/action-rbac-local`) with `origin/develop`, resolve all merge conflicts, map all newly added `develop` routes and UI flows to action-RBAC, pass all test/typecheck gates, and prepare Draft PRs targeting `develop` with `ACTION_RBAC_ENABLED=false`.

**Architecture:** Merge `origin/develop` into BE `EC/action-rbac-local` directly and into FE `EC/action-rbac-local` inside an isolated git worktree (`c:\lng_system\lng-web\_worktrees\action-rbac-local-fe`). Extend BE's existing `actionRoutes.js` / `actionPolicy.js` / `routes.csv` / `actionRbacCases.js` projection contract for the 8 new `develop` endpoints, and align FE's `pageAccess.ts` / `appNavigation.ts` / `router.tsx` dual-mode checks.

**Tech Stack:**
- BE: Node.js, Express.js (CommonJS), Mongoose, Jest (`--runInBand`)
- FE: React, TypeScript, Vite, Vitest, ESLint (`tsc -b`, `vitest run`)
- Shell: Windows PowerShell 5.1 (use `;` + `$LASTEXITCODE`, never `&&`/`||`)

**Spec:** `docs/superpowers/specs/2026-12-23-action-rbac-develop-sync-design.md`

## Global Constraints

- Strict modular monolith: cross-module calls only via `<module>/public.js`; `npm run test:architecture -- --runInBand` must pass.
- `ACTION_RBAC_ENABLED` must remain opt-in (`process.env.ACTION_RBAC_ENABLED === 'true'`), defaulting to disabled.
- Every authenticated Express route must be registered 1:1 in `src/modules/auth/constants/actionRoutes.js` and `docs/auth/action-rbac/routes.csv`.
- Do NOT touch or modify `c:\lng_system\lng-web\lng-web-fe` (currently on `EC/vendor-refund-review` with uncommitted edits); all FE work runs in `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe`.
- NEVER merge PRs into `develop` or `main` automatically; push branch and open Draft PRs only.

## Review Focus

1. **`POST /api/design/assets` query-branched upload (`purpose=IDEA_REFERENCE` vs worker upload):** A seller with `DESIGN:UPLOAD_IDEA_REFERENCE` must NOT be able to upload non-reference design assets, and a designer with `DESIGN:UPLOAD_ASSET` must NOT bypass `IDEA_REFERENCE` restrictions. *(Pinned in Task 2 test)*
2. **Extension tracking report upload (`POST .../tracking-submissions/:submissionId/report`):** Must reject user tokens and extension tokens lacking the `TRACKING` capability, and accept only a shop-scoped extension token with `TRACKING`. *(Pinned in Task 2 test)*
3. **Finance refund-conflict separation (read vs resolve):** A user with `REFUNDS:READ_CONFLICTS` can read `/refund-conflicts/history` but must get 403 on `/refund-conflicts/preview` and `/refund-conflicts/resolve`. *(Pinned in Task 2 test)*
4. **Legacy mode (`ACTION_RBAC_ENABLED=false`) regression check:** All newly merged `develop` flows (`EC/idea-phase-1`, `EC/finance-ads-pagination`, cash-flow forecast, refund conflicts) must keep working identically when the flag is off. *(Pinned in Task 3 test)*
5. **FE `pageAccess.ts` ↔ `router.tsx` ↔ `appNavigation.ts` parity:** When `account.actionRbac` is true, `/portal/design/idea-tasks` and `/portal/finance/cash-flow` must remain accessible with their action grants and blocked without them; when `account.actionRbac` is false, legacy `DESIGN:IDEA_REQUEST` / `DESIGN:IDEA_TEAM_READ` / `FINANCE:READ` grants must continue to work. *(Pinned in Task 5 test)*

---

### Task 1: Sync BE `EC/action-rbac-local` with `origin/develop` and Resolve 9 Merge Conflicts

**Files:**
- Modify (conflicts):
  - `src/modules/design/services/designTask.service.js`
  - `src/modules/finance/repositories/financeImport.repository.js`
  - `src/modules/finance/services/financeImport.service.js`
  - `src/modules/finance/services/financeSettlement.service.js`
  - `src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service.js`
  - `src/modules/media/services/mediaAsset.service.js`
  - `src/modules/workScore/services/workScore.service.js`
  - `tests/finance/services/financeImport.service.test.js`
  - `tests/shipment/vendorTrackingPoll.persistence.test.js`

**Interfaces:**
- Consumes: `origin/develop` (up to `894f8b35` or latest fetched) and `EC/action-rbac-local` (`0f14995a`).
- Produces: Cleanly merged BE working tree with all 9 conflicts resolved, preserving both `develop` domain behavior and `actionAccess.service` (`canAction`/`allowedScopes`) guards.

- [ ] **Step 1: Fetch latest remote refs and start merge of `origin/develop`**

Run in `c:\lng_system\lng-web\lng-web-be`:
```powershell
git fetch origin; git merge --no-commit --no-ff origin/develop
```
Expected: Merge stops with conflicts in the 9 listed files (check `git diff --name-only --diff-filter=U`).

- [ ] **Step 2: Resolve Design, Media, and WorkScore conflicts (`EC/idea-phase-1` + RBAC)**

Inspect each conflict block in:
- `src/modules/design/services/designTask.service.js`
- `src/modules/media/services/mediaAsset.service.js`
- `src/modules/workScore/services/workScore.service.js`

Resolution rule: keep `origin/develop`'s team-owned idea scoping, private file access, and shopless work-score logic intact while retaining `EC/action-rbac-local`'s `canAction`/`allowedScopes` checks and `actionRbac` guards. Run `node -c` on all three files after editing.

- [ ] **Step 3: Resolve Finance and Integration/Shipment conflicts**

Inspect each conflict block in:
- `src/modules/finance/repositories/financeImport.repository.js`
- `src/modules/finance/services/financeImport.service.js`
- `src/modules/finance/services/financeSettlement.service.js`
- `src/modules/integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service.js`
- `tests/finance/services/financeImport.service.test.js`
- `tests/shipment/vendorTrackingPoll.persistence.test.js`

Resolution rule: preserve `origin/develop`'s Ads pagination / open settlement / tracking report logic AND `EC/action-rbac-local`'s action-scoped access checks and test assertions. Run `node -c` on all six files.

- [ ] **Step 4: Verify zero remaining conflict markers and stage resolved files**

Run:
```powershell
git diff --check; git diff --name-only --diff-filter=U
```
Expected: Empty output (exit code 0) for both commands.

- [ ] **Step 5: Run targeted tests for the conflicted modules (before adding new actionRoutes)**

Run:
```powershell
npx jest tests/finance/services/financeImport.service.test.js tests/finance/services/financeSettlement.service.test.js tests/media/services/mediaAsset.service.test.js tests/design/services/designTask.service.test.js tests/shipment/vendorTrackingPoll.persistence.test.js --runInBand
```
Expected: All 5 suites PASS. (Fix any subtle post-merge regression in these files before moving on.)

---

### Task 2: Map the 8 New BE Routes + `IDEA_REFERENCE` Branch in Action RBAC

**Files:**
- Modify: `src/modules/auth/constants/actionRoutes.js`
- Modify: `src/modules/auth/middlewares/actionPolicy.js`
- Modify: `docs/auth/action-rbac/routes.csv`
- Modify: `tests/auth/actionRbacCases.js`
- Test: `tests/auth/actionRbac.test.js`
- Test: `tests/auth/actionRbacMatrix.test.js`

**Interfaces:**
- Consumes: Express routers from Task 1 (`design`, `finance`, `integration/extensionCommand`).
- Produces: Complete 1:1 policy mappings for all 8 new routes + `POST /api/design/assets?purpose=IDEA_REFERENCE` branch, verified by `actionRbac.test.js` and `actionRbacMatrix.test.js`.

- [ ] **Step 1: Run `actionRbac.test.js` to confirm the exact failing unmapped routes**

Run:
```powershell
npx jest tests/auth/actionRbac.test.js --runInBand
```
Expected: FAIL on `Express authentication mounts match the policy keys` listing the 8 new routes from `origin/develop`.

- [ ] **Step 2: Add failing behavioral tests in `tests/auth/actionRbac.test.js` for the 3 Review Focus cases**

Add tests covering:
1. `POST /api/design/assets`: with `query: { purpose: 'IDEA_REFERENCE' }` requires `DESIGN:UPLOAD_IDEA_REFERENCE` (injecting legacy `DESIGN:IDEA_REQUEST`) and rejects `DESIGN:UPLOAD_ASSET`; without `IDEA_REFERENCE` requires `DESIGN:UPLOAD_ASSET` (injecting `DESIGN:WORK`) and rejects `DESIGN:UPLOAD_IDEA_REFERENCE`.
2. `POST /api/integration/extension-commands/agent/commands/:commandId/tracking-submissions/:submissionId/report`: accepts `@EXTENSION` with `capabilities: ['TRACKING']` and rejects `capabilities: ['ORDERS']` or user tokens.
3. Finance refund conflicts: `REFUNDS:READ_CONFLICTS` allows `GET /api/finance/refund-conflicts/history` and throws `Forbidden` on `GET /api/finance/refund-conflicts/preview` and `POST /api/finance/refund-conflicts/resolve`.

- [ ] **Step 3: Update `actionRoutes.js`, `actionPolicy.js`, `routes.csv`, and `actionRbacCases.js`**

Add the exact route policies in both `src/modules/auth/constants/actionRoutes.js` and `docs/auth/action-rbac/routes.csv`:
- `'GET /api/design/tasks/idea-options': ['DESIGN:LIST', 'DESIGN:READ']`
- `'PATCH /api/design/tasks/:taskId': ['DESIGN:UPDATE_IDEA', 'DESIGN:IDEA_REQUEST']`
- `'POST /api/design/assets': ['DESIGN:UPLOAD_ASSET|DESIGN:UPLOAD_IDEA_REFERENCE', 'DESIGN:WORK']`
- `'POST /api/finance/imports/settlements/open': ['FINANCE_IMPORTS:IMPORT_SETTLEMENTS|@EXTENSION', 'FINANCE:WRITE']`
- `'GET /api/finance/cash-flow/forecast': ['CASH_FLOW:READ', 'FINANCE:READ']`
- `'GET /api/finance/refund-conflicts/history': ['REFUNDS:READ_CONFLICTS', 'FINANCE:READ']`
- `'GET /api/finance/refund-conflicts/preview': ['REFUNDS:RESOLVE_CONFLICTS', 'FINANCE:WRITE']`
- `'POST /api/finance/refund-conflicts/resolve': ['REFUNDS:RESOLVE_CONFLICTS', 'FINANCE:WRITE']`
- `'POST /api/integration/extension-commands/agent/commands/:commandId/tracking-submissions/:submissionId/report': ['@EXTENSION', 'ORDERS:WRITE+FINANCE:WRITE']`

In `src/modules/auth/middlewares/actionPolicy.js`:
- In `selectBranch(expression, req)`: when `expression === 'DESIGN:UPLOAD_ASSET|DESIGN:UPLOAD_IDEA_REFERENCE'`, return `req.query?.purpose === 'IDEA_REFERENCE' ? 'DESIGN:UPLOAD_IDEA_REFERENCE' : 'DESIGN:UPLOAD_ASSET'`.
- In `servicePermissions(branch, legacy)`: when `code === 'DESIGN:UPLOAD_IDEA_REFERENCE'`, return `['DESIGN:IDEA_REQUEST']`.

In `tests/auth/actionRbacCases.js`:
- When `branch === 'DESIGN:UPLOAD_IDEA_REFERENCE'`, set `query.purpose = 'IDEA_REFERENCE'`.

- [ ] **Step 4: Run `actionRbac.test.js` and `actionRbacMatrix.test.js` to verify they pass**

Run:
```powershell
npx jest tests/auth/actionRbac.test.js tests/auth/actionRbacMatrix.test.js --runInBand
```
Expected: Both test suites PASS completely.

- [ ] **Step 5: Complete the merge commit on BE**

Run:
```powershell
git add -A; git commit -m "chore(sync): merge develop and map new design, finance, and tracking action policies"
```
Expected: Clean merge commit recorded on `EC/action-rbac-local`.

---

### Task 3: Full BE Verification Across Architecture, Auth, and Affected Modules

**Files:**
- Verify only (fix any failures discovered).

**Interfaces:**
- Consumes: Merged BE branch from Task 2.
- Produces: Verified green BE test suites under default flag (`ACTION_RBAC_ENABLED` unset/false) and action-RBAC unit/matrix suites.

- [ ] **Step 1: Run architecture and auth suites**

Run:
```powershell
npm run test:architecture -- --runInBand; if ($LASTEXITCODE -eq 0) { npm run test:auth -- --runInBand }
```
Expected: `architecture.contract.test.js` 100% PASS, `tests/auth` 100% PASS (0 failed).

- [ ] **Step 2: Run affected domain test suites (legacy mode default + new `develop` tests)**

Run:
```powershell
npx jest tests/design tests/finance tests/media tests/workScore tests/integration --runInBand
```
Expected: All suites PASS with `ACTION_RBAC_ENABLED` unset (verifies Review Focus #4).

- [ ] **Step 3: Inspect `git status` and commit any fixes**

Run:
```powershell
git status -sb
```
Expected: Clean working tree on `EC/action-rbac-local`.

---

### Task 4: Create Isolated FE Worktree, Sync `origin/develop`, and Resolve 11 Merge Conflicts

**Files:**
- Worktree path: `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe`
- Modify (conflicts inside worktree):
  - `src/features/portal/design/components/DesignTaskProductImage.tsx`
  - `src/features/portal/design/components/PsdTasksColumns.tsx`
  - `src/features/portal/design/pages/CreateIdeaTaskModal.tsx`
  - `src/features/portal/design/pages/IdeaTasksPage.tsx`
  - `src/features/portal/finance/components/FinanceOrderDetailModal.tsx`
  - `src/features/portal/finance/components/SettlementActivityModal.tsx`
  - `src/features/portal/orders/pages/FulfillmentInlineEditor.tsx`
  - `src/features/portal/reports/pages/ReportOrderCostPage.tsx`
  - `src/features/portal/vendor-submissions/pages/VendorSubmissionWorkbenchPage.tsx`
  - `src/test/app/layout/navigationSearchItems.test.ts`
  - `src/test/portal/design/pages/IdeaTasksPage.test.tsx`

**Interfaces:**
- Consumes: `origin/EC/action-rbac-local` and `origin/develop` in `c:\lng_system\lng-web\lng-web-fe`.
- Produces: Cleanly merged FE worktree with zero impact on `c:\lng_system\lng-web\lng-web-fe` (`EC/vendor-refund-review`).

- [ ] **Step 1: Fetch and create the isolated FE worktree**

Run:
```powershell
Push-Location "c:\lng_system\lng-web\lng-web-fe"; git fetch origin; git worktree add -b EC/action-rbac-local "c:\lng_system\lng-web\_worktrees\action-rbac-local-fe" origin/EC/action-rbac-local; Pop-Location
```
Expected: Worktree created at `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe` on local branch `EC/action-rbac-local`. Verify `c:\lng_system\lng-web\lng-web-fe` still has `EC/vendor-refund-review` untouched.

- [ ] **Step 2: Start merge of `origin/develop` inside the FE worktree**

Run:
```powershell
Push-Location "c:\lng_system\lng-web\_worktrees\action-rbac-local-fe"; git merge --no-commit --no-ff origin/develop; Pop-Location
```
Expected: Merge stops with the 11 conflicted files.

- [ ] **Step 3: Resolve Design conflicts (5 files)**

Resolve conflicts in `DesignTaskProductImage.tsx`, `PsdTasksColumns.tsx`, `CreateIdeaTaskModal.tsx`, `IdeaTasksPage.tsx`, and `IdeaTasksPage.test.tsx`: keep `origin/develop`'s Idea Phase 1 UI/team-scoping features AND `EC/action-rbac-local`'s `useActionAccess` / `canActionAccess` action checks.

- [ ] **Step 4: Resolve Finance, Orders, Reports, Vendor Submissions, and Navigation conflicts (6 files)**

Resolve conflicts in `FinanceOrderDetailModal.tsx`, `SettlementActivityModal.tsx`, `FulfillmentInlineEditor.tsx`, `ReportOrderCostPage.tsx`, `VendorSubmissionWorkbenchPage.tsx`, and `navigationSearchItems.test.ts`: preserve all `origin/develop` feature updates (refund conflict UI, forecast, settlement modal details) while keeping `useActionAccess` / `canActionAccess` gating.

- [ ] **Step 5: Verify zero conflict markers**

Run:
```powershell
Push-Location "c:\lng_system\lng-web\_worktrees\action-rbac-local-fe"; git diff --check; git diff --name-only --diff-filter=U; Pop-Location
```
Expected: Empty output (exit code 0).

---

### Task 5: Align FE Action Access (`pageAccess.ts` / `router.tsx` / `appNavigation.ts`) and Verify FE Build & Tests

**Files:**
- Inspect/Modify (in `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe`):
  - `src/shared/auth/pageAccess.ts`
  - `src/app/layout/appNavigation.ts`
  - `src/app/router/router.tsx`
- Test:
  - `src/test/app/layout/appNavigation.test.ts`
  - `src/test/app/layout/navigationSearchItems.test.ts`
  - `src/test/portal/design/pages/IdeaTasksPage.test.tsx`
  - `src/test/portal/finance/` & `src/test/auth/`

**Interfaces:**
- Consumes: Merged FE worktree from Task 4 and BE action codes from Task 2 (`DESIGN:UPDATE_IDEA`, `DESIGN:UPLOAD_IDEA_REFERENCE`, `CASH_FLOW:READ`, `REFUNDS:READ_CONFLICTS`, `REFUNDS:RESOLVE_CONFLICTS`).
- Produces: Green FE `typecheck`, `lint`, and Vitest suites with committed merge on `EC/action-rbac-local`.

- [ ] **Step 1: Verify `pageAccess.ts`, `appNavigation.ts`, and `router.tsx` parity with BE action codes**

Check that:
- `/portal/design/idea-tasks` allows `DESIGN:LIST` / `DESIGN:CREATE` / `DESIGN:UPDATE_IDEA` in action mode and preserves `DESIGN:IDEA_REQUEST` / `DESIGN:IDEA_TEAM_READ` in legacy mode.
- `/portal/finance/cash-flow` allows `CASH_FLOW:READ` in action mode and `FINANCE:READ` in legacy mode.
- Refund conflict actions in Finance UI gate on `REFUNDS:READ_CONFLICTS` / `REFUNDS:RESOLVE_CONFLICTS` in action mode and `FINANCE:READ` / `FINANCE:WRITE` in legacy mode.

- [ ] **Step 2: Add/update unit test asserting Review Focus #5 (dual-mode access parity)**

Add assertions in `src/test/app/layout/appNavigation.test.ts` (or `src/test/auth/`) verifying `/portal/design/idea-tasks` and `/portal/finance/cash-flow` visibility under both `actionRbac: true` (with and without grants) and `actionRbac: false` (legacy `DESIGN:IDEA_REQUEST` / `FINANCE:READ`).

- [ ] **Step 3: Ensure `node_modules` is available and run FE `typecheck` + targeted Vitest suites**

Run inside `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe` (install or link `node_modules` if the worktree does not have it):
```powershell
npm run typecheck; if ($LASTEXITCODE -eq 0) { npx vitest run src/test/auth src/test/app/layout src/test/portal/design src/test/portal/finance src/test/portal/orders/components/FulfillmentInlineEditor.test.tsx src/test/portal/vendor-submissions --project unit --maxWorkers=2 }
```
Expected: `tsc -b` exits 0 and all targeted unit tests PASS.

- [ ] **Step 4: Run FE UI tests for affected pages and full `lint`**

Run:
```powershell
npx vitest run src/test/portal/design/pages/IdeaTasksPage.test.tsx src/test/portal/vendor-submissions/pages/VendorSubmissionWorkbenchPage.test.tsx --project ui --maxWorkers=2; if ($LASTEXITCODE -eq 0) { npm run lint }
```
Expected: PASS with 0 errors.

- [ ] **Step 5: Commit the FE merge**

Run:
```powershell
git add -A; git commit -m "chore(sync): merge develop and align design and finance action access"
```
Expected: Clean commit on `EC/action-rbac-local` inside the FE worktree.

---

### Task 6: Cross-Repo Pre-PR Audit & Open Draft PRs Targeting `develop`

**Files:**
- Both repos (`c:\lng_system\lng-web\lng-web-be` and `c:\lng_system\lng-web\_worktrees\action-rbac-local-fe`).

**Interfaces:**
- Consumes: Clean, tested `EC/action-rbac-local` branches in both BE and FE.
- Produces: Pushed branches and Draft PR links targeting `develop` (never auto-merged).

- [ ] **Step 1: Verify `ACTION_RBAC_ENABLED` default is `false`/off and no `.env`/secrets are staged**

Run in BE:
```powershell
git status -sb; git grep -n "ACTION_RBAC_ENABLED" src/
```
Expected: Only opt-in checks (`=== 'true'` / `!== 'true'`), clean tree, no `.env` tracked.

- [ ] **Step 2: Verify `c:\lng_system\lng-web\lng-web-fe` (`EC/vendor-refund-review`) is completely untouched**

Run:
```powershell
Push-Location "c:\lng_system\lng-web\lng-web-fe"; git status -sb; Pop-Location
```
Expected: Still on `EC/vendor-refund-review` with the user's original uncommitted files intact.

- [ ] **Step 3: Push both `EC/action-rbac-local` branches and open Draft PRs to `develop`**

Run (only after user confirms ready to push/open PR, or as the final step of execution):
```powershell
# BE
git push -u origin EC/action-rbac-local
# FE (from worktree)
Push-Location "c:\lng_system\lng-web\_worktrees\action-rbac-local-fe"; git push -u origin EC/action-rbac-local; Pop-Location
```
Open Draft PRs targeting `develop` with summary of sync, 8 mapped BE routes, verification output, and explicit note that `ACTION_RBAC_ENABLED=false` (Milestone 2 covers Redis cache + live migration). Wait for user review/testing — **do not merge**.
