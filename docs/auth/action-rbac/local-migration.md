# Local action RBAC

Use an isolated single-node MongoDB replica set. Restore a sanitized copy of the business
collections and account IDs. For a fresh start leave `permissions`, `roles`,
`scopedrolepermissions` and `accessassignments` empty. Keep the existing scope registry for
reconciliation. Remove passwords, sessions, external credentials and login identifiers from the copy.
Use a separate local administrator and disable external integrations and background jobs.

The migration accepts only `127.0.0.1` and databases named `lng_web_be_rbac_local` or
`lng_web_be_rbac_qa`. Set `ACTION_RBAC_LOCAL_URI` to the loopback MongoDB URI with an explicit
port and database, without credentials or query options. Supply `ACTION_RBAC_LOCAL_USER`
and `ACTION_RBAC_LOCAL_PASSWORD` through the local process environment with authentication
against the admin database. Use an isolated test environment with `APP_ENV=test`,
`MONGODB_URI` pointing to this same local database and fresh JWT secrets.

1. Run `npm run rbac:local` and inspect the database, missing roles, actions and scope changes.
2. Run `npm run rbac:local -- --apply` to add missing records.
3. Repeat the dry run. All missing and sync counts should be zero. Existing role edits and
   assignments are preserved. A stale registry entry with active assignments requires manual
   review. No assignment is moved by matching a shop or team name.
4. Run the application with `ACTION_RBAC_ENABLED=true`. Use **Accounts → Manage scoped access**
   to add a role for a shop, team, department, vendor or Own (self). Use **Global access**
   only for actions meant to apply system-wide. Check **Access control → Roles** before granting.

The starter roles in `src/modules/auth/constants/localActionRoles.js` use explicit action lists.
The scope in the role description is guidance for administrators. The assignment determines
the actual scope. `STAFF_SELF` uses own access. `USER` grants nothing and global `SUPER_ADMIN`
has built-in full access. The seed creates no accounts or assignments. It is additive, so
running it on a database that already contains legacy roles will not replace those roles.
Keep the original snapshot for rollback and testing. Do not run the legacy role seed on this copy.
