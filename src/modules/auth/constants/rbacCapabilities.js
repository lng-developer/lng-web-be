// Canonical Action-RBAC Capabilities (16 Domains, ~68 Capabilities).
// Single source of truth: Admin UI, Roles, and DB Permission catalog store only these
// clean capability codes; actionAccess.service expands them at runtime into underlying
// route/service action codes so every API route and FE guard stays 100% enforced.

const SHARED_READ_LOOKUPS = [
  'SHOPS:LOOKUP', 'LISTINGS:LOOKUP', 'MEDIA:READ', 'MEDIA:DOWNLOAD',
];

const RBAC_CAPABILITIES = Object.freeze([
  // 1. DASHBOARD
  {
    code: 'DASHBOARD:VIEW',
    domain: 'Dashboard',
    name: 'View dashboard',
    description: 'View main dashboard overview, order summary, listings, and rankings.',
    actions: ['DASHBOARD:READ_LISTINGS', 'DASHBOARD:READ_ORDERS', 'DASHBOARD:READ_RANKING', 'SHOPS:LOOKUP'],
  },
  {
    code: 'DASHBOARD:VIEW_PROFIT',
    domain: 'Dashboard',
    name: 'View dashboard profit',
    description: 'View profit and financial margin widgets on the dashboard.',
    actions: ['DASHBOARD:READ_PROFIT'],
  },

  // 2. ORDERS
  {
    code: 'ORDERS:VIEW',
    domain: 'Orders',
    name: 'View orders & customers',
    description: 'View orders, timeline, customizations, customer profiles, and order imports.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'ORDERS:LIST', 'ORDERS:READ', 'ORDERS:READ_PII', 'ORDERS:READ_TIMELINE', 'ORDERS:READ_RECHECK_JOB',
      'ORDER_CASES:READ', 'ORDER_IMPORTS:LIST', 'ORDER_IMPORTS:READ', 'ORDER_IMPORTS:READ_ISSUES',
      'ORDER_IMPORTS:READ_PROGRESS', 'ORDER_IMPORTS:READ_RAW',
      'CUSTOMIZATIONS:LIST', 'CUSTOMIZATIONS:READ', 'CUSTOMIZATIONS:READ_RAW', 'CUSTOMIZATIONS:INSPECT_ZIP',
      'CUSTOMERS:LIST', 'CUSTOMERS:READ_DETAIL', 'CUSTOMERS:READ_PII', 'CUSTOMERS:READ_SUMMARY', 'CUSTOMERS:READ_TIMELINE',
    ],
  },
  {
    code: 'ORDERS:IMPORT',
    domain: 'Orders',
    name: 'Import orders',
    description: 'Import orders from Excel, Etsy manifests, and retry import jobs.',
    actions: [
      'ORDER_IMPORTS:ATTACH_ETSY_MANIFEST', 'ORDER_IMPORTS:IMPORT_ETSY', 'ORDER_IMPORTS:IMPORT_EXCEL',
      'ORDER_IMPORTS:RETRY', 'ORDER_IMPORTS:RETRY_POST_IMPORT', 'ORDER_IMPORTS:UPDATE_ISSUE',
      'ORDER_IMPORTS:UPLOAD_ETSY_ASSET', 'MEDIA:UPLOAD',
    ],
  },
  {
    code: 'ORDERS:UPDATE',
    domain: 'Orders',
    name: 'Update orders & customizations',
    description: 'Edit addresses, shipping, notes, quantities, replacements, cancellations, and customization parsing.',
    actions: [
      'ORDERS:CANCEL_ITEM', 'ORDERS:OVERRIDE_ADDRESS', 'ORDERS:RECOVER_VENDOR_MATCH',
      'ORDERS:REPLACE_ITEM', 'ORDERS:REPLACE_ORDER', 'ORDERS:UPDATE_ADDRESS', 'ORDERS:UPDATE_BUYER',
      'ORDERS:UPDATE_CS_NOTE', 'ORDERS:UPDATE_QUANTITY', 'ORDERS:UPDATE_SHIPPING_SERVICE', 'ORDERS:VALIDATE_ADDRESS',
      'CUSTOMIZATIONS:CREATE_PENDING', 'CUSTOMIZATIONS:EXTRACT_IMAGES', 'CUSTOMIZATIONS:FETCH_ASSETS',
      'CUSTOMIZATIONS:MARK_FAILED', 'CUSTOMIZATIONS:MARK_PARSED', 'CUSTOMIZATIONS:REQUEST_REVIEW', 'CUSTOMIZATIONS:RETRY',
      'CUSTOMERS:ADD_NOTE', 'CUSTOMERS:UPDATE_CARE_STATUS', 'MEDIA:UPLOAD',
    ],
  },
  {
    code: 'ORDERS:MANAGE_CASES',
    domain: 'Orders',
    name: 'Manage order cases',
    description: 'Create, comment on, update, resolve, and cancel customer order cases.',
    actions: ['ORDER_CASES:CREATE', 'ORDER_CASES:COMMENT', 'ORDER_CASES:UPDATE', 'ORDER_CASES:RESOLVE', 'ORDER_CASES:CANCEL'],
  },
  {
    code: 'ORDERS:MANAGE_REFUNDS',
    domain: 'Orders',
    name: 'Manage refunds',
    description: 'Review, allocate, confirm, and resolve customer and vendor refunds.',
    actions: [
      'REFUNDS:LIST_UNALLOCATED', 'REFUNDS:READ_CONFLICTS', 'REFUNDS:READ_REVIEWS',
      'REFUNDS:ALLOCATE', 'REFUNDS:CONFIRM', 'REFUNDS:RESOLVE_CONFLICTS',
      'VENDOR_REFUNDS:READ', 'VENDOR_REFUNDS:ADJUST', 'CUSTOMERS:READ_FINANCIALS',
    ],
  },
  {
    code: 'ORDERS:EXPORT',
    domain: 'Orders',
    name: 'Export orders & customers',
    description: 'Export order and customer datasets to CSV/Excel.',
    actions: ['ORDERS:EXPORT', 'CUSTOMERS:EXPORT'],
  },

  // 3. FULFILLMENT & SHIPMENTS
  {
    code: 'FULFILLMENT:VIEW',
    domain: 'Fulfillment',
    name: 'View fulfillment & shipments',
    description: 'View fulfillment plans, vendor submissions, shipments, and tracking logs.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'FULFILLMENT:LIST', 'FULFILLMENT:LIST_PENDING', 'FULFILLMENT:READ_JOB',
      'FULFILLMENT_PLANS:LOOKUP_VENDOR_PRODUCTS', 'FULFILLMENT_PLANS:PREVIEW', 'FULFILLMENT_PLANS:READ', 'FULFILLMENT_PLANS:SEARCH_CANDIDATES',
      'VENDOR_SUBMISSIONS:LIST', 'VENDOR_SUBMISSIONS:READ', 'VENDOR_SUBMISSIONS:PREVIEW_PAYLOAD',
      'SHIPMENTS:LIST', 'SHIPMENTS:READ', 'SHIPMENTS:PREVIEW_TRACKING', 'SHIPMENTS:READ_SYNC_CONFIG', 'SHIPMENTS:READ_WEBHOOK_LOGS',
      'TRACKING_SUBMISSIONS:LIST', 'TRACKING_SUBMISSIONS:LIST_ORDERS', 'TRACKING_SUBMISSIONS:PREVIEW', 'TRACKING_SUBMISSIONS:READ', 'TRACKING_SUBMISSIONS:READ_RESULT',
    ],
  },
  {
    code: 'FULFILLMENT:PLAN',
    domain: 'Fulfillment',
    name: 'Plan & recheck fulfillment',
    description: 'Select vendor products and recheck fulfillment plans.',
    actions: ['FULFILLMENT_PLANS:SELECT', 'FULFILLMENT_PLANS:RECHECK'],
  },
  {
    code: 'FULFILLMENT:SUBMIT_VENDOR',
    domain: 'Fulfillment',
    name: 'Submit orders to vendors',
    description: 'Create, place, simulate, submit, retry, reconcile, or cancel vendor submissions.',
    actions: [
      'VENDOR_SUBMISSIONS:BULK_CREATE', 'VENDOR_SUBMISSIONS:CREATE', 'VENDOR_SUBMISSIONS:PLACE',
      'VENDOR_SUBMISSIONS:SIMULATE', 'VENDOR_SUBMISSIONS:SUBMIT', 'VENDOR_SUBMISSIONS:MARK_SUBMITTED',
      'VENDOR_SUBMISSIONS:MARK_FAILED', 'VENDOR_SUBMISSIONS:RECONCILE', 'VENDOR_SUBMISSIONS:RETRY', 'VENDOR_SUBMISSIONS:CANCEL',
    ],
  },
  {
    code: 'FULFILLMENT:MANAGE_SHIPMENTS',
    domain: 'Fulfillment',
    name: 'Manage shipments & tracking',
    description: 'Create/update shipments, apply manual tracking, sync tracking, and submit tracking batches.',
    actions: [
      'SHIPMENTS:CREATE', 'SHIPMENTS:APPLY_MANUAL_TRACKING', 'SHIPMENTS:BULK_RECHECK', 'SHIPMENTS:RECHECK',
      'SHIPMENTS:RECHECK_VENDOR', 'SHIPMENTS:RUN_SYNC', 'SHIPMENTS:UPDATE_CONFIRMATION', 'SHIPMENTS:UPDATE_STATUS',
      'SHIPMENTS:UPDATE_SYNC_CONFIG', 'SHIPMENTS:UPDATE_TRACKING',
      'TRACKING_SUBMISSIONS:CREATE', 'TRACKING_SUBMISSIONS:UPDATE_MANUAL_STATUS',
    ],
  },
  {
    code: 'FULFILLMENT:EXPORT',
    domain: 'Fulfillment',
    name: 'Export shipments & submissions',
    description: 'Export vendor submissions and shipment records.',
    actions: ['VENDOR_SUBMISSIONS:EXPORT', 'SHIPMENTS:EXPORT'],
  },

  // 4. DESIGN (PSD + IDEA)
  {
    code: 'DESIGN:VIEW',
    domain: 'Design',
    name: 'View design tasks & files',
    description: 'View PSD and Idea tasks, submissions, workload, design files, and assignees.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'DESIGN:LIST', 'DESIGN:READ', 'DESIGN:LIST_PSD', 'DESIGN:LIST_FILES', 'DESIGN:LIST_ASSIGNEES',
      'DESIGN:READ_SUBMISSIONS', 'DESIGN:READ_WORKLOAD', 'DESIGN:READ_SCORES',
    ],
  },
  {
    code: 'DESIGN:CREATE',
    domain: 'Design',
    name: 'Create & edit design requests',
    description: 'Create Idea tasks, edit Idea requests, request PSD templates, and upload reference files.',
    actions: [
      'DESIGN:CREATE', 'DESIGN:UPDATE_IDEA', 'DESIGN:REQUEST_PSD', 'DESIGN:UPDATE_PRIORITY',
      'DESIGN:UPLOAD_IDEA_REFERENCE', 'LISTINGS:REQUEST_PSD', 'LISTING_VARIANTS:REQUEST_PSD', 'MEDIA:UPLOAD',
    ],
  },
  {
    code: 'DESIGN:WORK',
    domain: 'Design',
    name: 'Work & submit designs',
    description: 'Start design tasks, upload output assets, and submit PSD/Idea work.',
    actions: ['DESIGN:START', 'DESIGN:SUBMIT', 'DESIGN:UPLOAD_ASSET', 'MEDIA:UPLOAD'],
  },
  {
    code: 'DESIGN:ASSIGN',
    domain: 'Design',
    name: 'Assign design tasks',
    description: 'Assign or bulk-assign PSD and Idea tasks to designers.',
    actions: ['DESIGN:ASSIGN', 'DESIGN:BULK_ASSIGN', 'DESIGN:LIST_ASSIGNEES'],
  },
  {
    code: 'DESIGN:REVIEW',
    domain: 'Design',
    name: 'Review & approve designs',
    description: 'Approve, reject, reopen, replace PSD, or manage design submissions.',
    actions: [
      'DESIGN:APPROVE', 'DESIGN:REJECT', 'DESIGN:REOPEN', 'DESIGN:REPLACE_PSD',
      'DESIGN:DELETE_SUBMISSION', 'DESIGN:OVERRIDE_SCORE', 'DESIGN:VOID_SCORE', 'MEDIA:UPLOAD',
    ],
  },
  {
    code: 'DESIGN:CANCEL',
    domain: 'Design',
    name: 'Cancel or delete design tasks',
    description: 'Cancel or delete PSD and Idea tasks.',
    actions: ['DESIGN:CANCEL', 'DESIGN:DELETE'],
  },
  {
    code: 'DESIGN:EXPORT',
    domain: 'Design',
    name: 'Export design reports',
    description: 'Export PSD tasks, design tasks, and design file lists.',
    actions: ['DESIGN:EXPORT_FILES', 'DESIGN:EXPORT_PSD', 'DESIGN:EXPORT_TASKS'],
  },

  // 5. PRODUCTION
  {
    code: 'PRODUCTION:VIEW',
    domain: 'Production',
    name: 'View production queue',
    description: 'View production tasks, scale queue, customizations, and assignees.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'PRODUCTION:LIST', 'PRODUCTION:READ', 'PRODUCTION:READ_QUEUE', 'PRODUCTION:LIST_ASSIGNEES',
      'CUSTOMIZATIONS:LIST', 'CUSTOMIZATIONS:READ',
    ],
  },
  {
    code: 'PRODUCTION:WORK',
    domain: 'Production',
    name: 'Scale & submit production files',
    description: 'Claim tasks, upload scaled outputs, add/remove file checks, update notes, and submit for QC.',
    actions: [
      'PRODUCTION:CLAIM', 'PRODUCTION:ATTACH_OUTPUT', 'PRODUCTION:ADD_FILE_CHECK', 'PRODUCTION:REMOVE_FILE_CHECK',
      'PRODUCTION:SUBMIT_QC', 'PRODUCTION:UPDATE_DESIGN_NOTE', 'MEDIA:UPLOAD',
    ],
  },
  {
    code: 'PRODUCTION:ASSIGN',
    domain: 'Production',
    name: 'Assign production tasks',
    description: 'Assign or bulk-assign production tasks and recheck blocked PSDs.',
    actions: [
      'PRODUCTION:ASSIGN_DESIGN', 'PRODUCTION:BULK_ASSIGN', 'PRODUCTION:RECHECK',
      'PRODUCTION:RECHECK_BLOCKED_PSD', 'PRODUCTION:LIST_ASSIGNEES',
    ],
  },
  {
    code: 'PRODUCTION:QC_REVIEW',
    domain: 'Production',
    name: 'QC review & mark sent',
    description: 'Pass or reject production QC and mark tasks as sent.',
    actions: ['PRODUCTION:PASS_QC', 'PRODUCTION:REJECT_QC', 'PRODUCTION:MARK_SENT', 'PRODUCTION:BULK_MARK_SENT'],
  },
  {
    code: 'PRODUCTION:EXPORT',
    domain: 'Production',
    name: 'Export production & QC',
    description: 'Export production task and QC reports.',
    actions: ['PRODUCTION:EXPORT', 'PRODUCTION:EXPORT_QC'],
  },

  // 6. WORK SCORES
  {
    code: 'WORK_SCORES:VIEW',
    domain: 'Work Scores',
    name: 'View work scores',
    description: 'View design and production work scores and summaries.',
    actions: ['WORK_SCORES:READ', 'WORK_SCORES:SUMMARIZE', 'WORK_SCORES:READ_SELF', 'WORK_SCORES:SUMMARIZE_SELF'],
  },
  {
    code: 'WORK_SCORES:ADJUST',
    domain: 'Work Scores',
    name: 'Override or void scores',
    description: 'Override point values or void work score records.',
    actions: ['WORK_SCORES:OVERRIDE', 'WORK_SCORES:VOID'],
  },
  {
    code: 'WORK_SCORES:MANAGE_RULES',
    domain: 'Work Scores',
    name: 'Manage score rules',
    description: 'View and configure work score point rules.',
    globalOnly: true,
    actions: ['WORK_SCORE_RULES:READ', 'WORK_SCORE_RULES:UPDATE'],
  },

  // 7. CATALOG
  {
    code: 'CATALOG:VIEW',
    domain: 'Catalog',
    name: 'View catalog & listings',
    description: 'View listings, variants, product groups, and internal templates.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'LISTINGS:LIST', 'LISTINGS:READ', 'LISTINGS:READ_SUMMARY', 'LISTING_VARIANTS:LIST',
      'PRODUCT_GROUPS:LIST', 'INTERNAL_TEMPLATES:LIST', 'INTERNAL_TEMPLATES:READ',
    ],
  },
  {
    code: 'CATALOG:MANAGE',
    domain: 'Catalog',
    name: 'Manage catalog & listings',
    description: 'Create, update, approve/reject listings, variants, groups, templates, and export catalog.',
    actions: [
      'LISTINGS:CREATE', 'LISTINGS:UPDATE', 'LISTINGS:APPROVE', 'LISTINGS:REJECT', 'LISTINGS:EXPORT',
      'LISTING_VARIANTS:CREATE', 'LISTING_VARIANTS:UPDATE', 'LISTING_VARIANTS:APPLY_PSD_BATCH',
      'PRODUCT_GROUPS:CREATE', 'PRODUCT_GROUPS:UPDATE',
      'INTERNAL_TEMPLATES:CREATE', 'INTERNAL_TEMPLATES:UPDATE', 'CATALOG_ASSETS:UPLOAD',
      'MEDIA:LIST', 'MEDIA:UPLOAD', 'MEDIA:PUBLISH',
    ],
  },
  {
    code: 'CATALOG:SYNC_IMAGES',
    domain: 'Catalog',
    name: 'Sync listing images',
    description: 'View, start, pause, resume, retry, and schedule listing image sync jobs.',
    actions: [
      'LISTING_IMAGE_SYNC:LIST', 'LISTING_IMAGE_SYNC:READ', 'LISTING_IMAGE_SYNC:LIST_SCHEDULES',
      'LISTING_IMAGE_SYNC:CREATE', 'LISTING_IMAGE_SYNC:PAUSE', 'LISTING_IMAGE_SYNC:RESUME',
      'LISTING_IMAGE_SYNC:RETRY', 'LISTING_IMAGE_SYNC:UPDATE_SCHEDULE',
    ],
  },

  // 8. MAPPING
  {
    code: 'MAPPING:VIEW',
    domain: 'Mapping',
    name: 'View mapping rules',
    description: 'View SKU, normalization, semantic, config, alias, and vendor routing rules.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'MAPPING:LOOKUP_SHOPS', 'MAPPING:READ_HISTORY', 'MAPPING:CHECK_CONFLICTS', 'MAPPING:PREVIEW_RULE',
      'SKU_NORMALIZE_RULES:LIST', 'SKU_NORMALIZE_RULES:READ', 'SKU_NORMALIZE_RULES:PREVIEW_ACTIVATION', 'SKU_NORMALIZE_RULES:READ_BACKFILL',
      'SKU_CONFIG_RULES:LIST', 'SKU_CONFIG_RULES:READ',
      'NORMALIZATION_RULES:LIST', 'NORMALIZATION_RULES:READ',
      'SEMANTIC_RULES:LIST', 'SEMANTIC_RULES:READ',
      'VALUE_ALIASES:LIST', 'VALUE_ALIASES:READ',
      'VENDOR_ROUTING_RULES:LIST', 'VENDOR_ROUTING_RULES:READ',
    ],
  },
  {
    code: 'MAPPING:MANAGE',
    domain: 'Mapping',
    name: 'Manage mapping rules',
    description: 'Create, update, activate, and reorder all mapping and routing rules.',
    actions: [
      'SKU_NORMALIZE_RULES:CREATE', 'SKU_NORMALIZE_RULES:UPDATE', 'SKU_NORMALIZE_RULES:ACTIVATE',
      'SKU_CONFIG_RULES:CREATE', 'SKU_CONFIG_RULES:UPDATE',
      'NORMALIZATION_RULES:CREATE', 'NORMALIZATION_RULES:UPDATE',
      'SEMANTIC_RULES:CREATE', 'SEMANTIC_RULES:UPDATE',
      'VALUE_ALIASES:CREATE', 'VALUE_ALIASES:UPDATE',
      'VENDOR_ROUTING_RULES:CREATE', 'VENDOR_ROUTING_RULES:UPDATE', 'VENDOR_ROUTING_RULES:REORDER',
    ],
  },

  // 9. VENDORS
  {
    code: 'VENDORS:VIEW',
    domain: 'Vendors',
    name: 'View vendors & catalogs',
    description: 'View vendor directory, products, cost centers, and vendor migration.',
    globalOnly: true,
    actions: [
      'VENDORS:LIST', 'VENDORS:READ_DETAIL',
      'VENDOR_PRODUCTS:LIST', 'VENDOR_PRODUCTS:READ',
      'VENDOR_COST_CENTERS:LIST', 'VENDOR_MIGRATION:READ',
      'VENDOR_INTEGRATIONS:READ_CONFIG', 'VENDOR_INTEGRATIONS:READ_CATALOG', 'VENDOR_INTEGRATIONS:LIST_LINES',
      'VENDOR_INTEGRATIONS:READ_ORDER', 'VENDOR_INTEGRATIONS:READ_TRACKING',
    ],
  },
  {
    code: 'VENDORS:MANAGE',
    domain: 'Vendors',
    name: 'Manage vendors & products',
    description: 'Create/update vendors, vendor products, cost centers, exports, and migrations.',
    globalOnly: true,
    actions: [
      'VENDORS:CREATE', 'VENDORS:UPDATE',
      'VENDOR_PRODUCTS:CREATE', 'VENDOR_PRODUCTS:UPDATE', 'VENDOR_PRODUCTS:CLONE', 'VENDOR_PRODUCTS:EXPORT',
      'VENDOR_PRODUCTS:IMPORT', 'VENDOR_PRODUCTS:IMPORT_CATALOG', 'VENDOR_PRODUCTS:SYNC',
      'VENDOR_COST_CENTERS:CREATE', 'VENDOR_COST_CENTERS:UPDATE', 'VENDOR_COST_CENTERS:CLONE', 'VENDOR_COST_CENTERS:IMPORT',
      'VENDOR_MIGRATION:ASSIGN_GROUP',
    ],
  },
  {
    code: 'VENDORS:MANAGE_INTEGRATIONS',
    domain: 'Vendors',
    name: 'Manage vendor API integrations',
    description: 'Configure, test, refresh credentials, import catalogs, or delete vendor API configs.',
    globalOnly: true,
    actions: [
      'VENDOR_INTEGRATIONS:UPDATE_CONFIG', 'VENDOR_INTEGRATIONS:DELETE_CONFIG',
      'VENDOR_INTEGRATIONS:IMPORT_CATALOG', 'VENDOR_INTEGRATIONS:REFRESH_CREDENTIAL', 'VENDOR_INTEGRATIONS:TEST_CONNECTION',
    ],
  },

  // 10. SHOPS
  {
    code: 'SHOPS:VIEW',
    domain: 'Shops',
    name: 'View shops',
    description: 'List shops and view shop details.',
    actions: ['SHOPS:LIST', 'SHOPS:LOOKUP', 'SHOPS:READ_DETAIL'],
  },
  {
    code: 'SHOPS:MANAGE',
    domain: 'Shops',
    name: 'Manage shops',
    description: 'Create shops and change shop status.',
    globalOnly: true,
    actions: ['SHOPS:CREATE', 'SHOPS:CHANGE_STATUS'],
  },

  // 11. EXTENSIONS
  {
    code: 'EXTENSIONS:VIEW',
    domain: 'Extensions',
    name: 'View extension agents & logs',
    description: 'View connected extension agents, command logs, and sync schedules.',
    actions: [
      'SHOPS:LOOKUP', 'EXTENSION_AGENTS:LIST', 'EXTENSION_AGENTS:READ_MANAGEMENT',
      'EXTENSION_COMMANDS:LIST', 'ORDER_SCHEDULES:LIST', 'FINANCE_SCHEDULES:LIST', 'TRACKING_SCHEDULES:LIST',
    ],
  },
  {
    code: 'EXTENSIONS:RUN_COMMANDS',
    domain: 'Extensions',
    name: 'Run extension commands',
    description: 'Trigger manual order/finance/tracking commands and pause/resume extension agents.',
    actions: [
      'EXTENSION_AGENTS:PAUSE',
      'EXTENSION_COMMANDS:IMPORT_NEW_ORDERS', 'EXTENSION_COMMANDS:IMPORT_ADS_SPEND',
      'EXTENSION_COMMANDS:IMPORT_TRANSACTIONS', 'EXTENSION_COMMANDS:IMPORT_SETTLEMENTS',
      'EXTENSION_COMMANDS:UPLOAD_TRACKING', 'EXTENSION_COMMANDS:TEST_CONNECTION',
      'FINANCE_SCHEDULES:RUN', 'TRACKING_SCHEDULES:RUN',
    ],
  },
  {
    code: 'EXTENSIONS:MANAGE_SCHEDULES',
    domain: 'Extensions',
    name: 'Manage extension schedules',
    description: 'Update automated order, finance, and tracking sync schedules.',
    actions: ['ORDER_SCHEDULES:UPDATE', 'FINANCE_SCHEDULES:UPDATE', 'TRACKING_SCHEDULES:UPDATE'],
  },
  {
    code: 'EXTENSIONS:MANAGE_TOKENS',
    domain: 'Extensions',
    name: 'Manage extension tokens',
    description: 'List, create, and revoke extension authentication tokens.',
    actions: ['EXTENSION_TOKENS:LIST', 'EXTENSION_TOKENS:CREATE', 'EXTENSION_TOKENS:REVOKE'],
  },

  // 12. FINANCE
  {
    code: 'FINANCE:VIEW',
    domain: 'Finance',
    name: 'View finance & settlements',
    description: 'View finance snapshots, cost/profit, settlements, cash flow, ads mappings, and imports.',
    actions: [
      ...SHARED_READ_LOOKUPS,
      'FINANCE:LIST_FILTERS',
      'FINANCE_SNAPSHOTS:LIST', 'FINANCE_SNAPSHOTS:READ', 'FINANCE_SNAPSHOTS:READ_SUMMARY',
      'FINANCE_SNAPSHOTS:READ_COST', 'FINANCE_SNAPSHOTS:READ_PROFIT',
      'FINANCE_IMPORTS:LIST', 'FINANCE_IMPORTS:READ', 'FINANCE_IMPORTS:READ_ADS',
      'FINANCE_IMPORTS:READ_SETTLEMENTS', 'FINANCE_IMPORTS:READ_TRANSACTIONS', 'FINANCE_IMPORTS:CHECK_SETTLEMENT',
      'SETTLEMENTS:LIST', 'SETTLEMENTS:READ', 'SETTLEMENTS:READ_RECONCILIATION',
      'CASH_FLOW:READ', 'ADS_IMPORTS:READ_UNASSIGNED', 'ADS_MAPPINGS:READ', 'REVENUE_TARGETS:READ',
    ],
  },
  {
    code: 'FINANCE:IMPORT',
    domain: 'Finance',
    name: 'Import finance data',
    description: 'Upload and reprocess ads, transaction, and settlement imports and ads mappings.',
    actions: [
      'FINANCE_IMPORTS:IMPORT_ADS', 'FINANCE_IMPORTS:IMPORT_SETTLEMENTS', 'FINANCE_IMPORTS:IMPORT_TRANSACTIONS',
      'FINANCE_IMPORTS:REPROCESS', 'ADS_MAPPINGS:UPSERT',
    ],
  },
  {
    code: 'FINANCE:RECONCILE',
    domain: 'Finance',
    name: 'Recalculate & reconcile finance',
    description: 'Recalculate order/item snapshots and reconcile settlements.',
    actions: [
      'FINANCE_SNAPSHOTS:BULK_RECALCULATE', 'FINANCE_SNAPSHOTS:RECALCULATE_ITEM', 'FINANCE_SNAPSHOTS:RECALCULATE_ORDER',
      'SETTLEMENTS:RECONCILE',
    ],
  },
  {
    code: 'FINANCE:MANAGE_TARGETS',
    domain: 'Finance',
    name: 'Manage revenue targets',
    description: 'Update monthly revenue targets.',
    globalOnly: true,
    actions: ['REVENUE_TARGETS:UPDATE'],
  },
  {
    code: 'FINANCE:EXPORT',
    domain: 'Finance',
    name: 'Export finance data',
    description: 'Export finance snapshots and ledgers.',
    actions: ['FINANCE_SNAPSHOTS:EXPORT'],
  },

  // 13. REPORTS
  {
    code: 'REPORTS:VIEW_OPERATIONS',
    domain: 'Reports',
    name: 'View operational reports',
    description: 'View operational, seller, team, product sales, buyer, coverage, and vendor reports.',
    actions: [
      'SHOPS:LOOKUP', 'REPORTS:LIST_FILTERS', 'REPORTS:READ_OPERATIONS', 'REPORTS:READ_DAILY',
      'REPORTS:READ_SELLER', 'REPORTS:READ_SELLER_DAILY', 'REPORTS:READ_TEAM',
      'REPORTS:READ_PRODUCT_SALES', 'REPORTS:READ_BUYERS', 'REPORTS:READ_COVERAGE', 'REPORTS:READ_VENDOR',
    ],
  },
  {
    code: 'REPORTS:VIEW_FINANCE',
    domain: 'Reports',
    name: 'View profit & ads reports',
    description: 'View profit, order profit, and ads spend reports.',
    actions: [
      'REPORTS:READ_PROFIT', 'REPORTS:READ_DAILY_PROFIT', 'REPORTS:READ_ORDER_PROFIT',
      'REPORTS:READ_ADS_CHANNEL', 'REPORTS:READ_ADS_DAILY', 'REPORTS:READ_ADS_SELLER', 'REPORTS:READ_ADS_SELLER_DAILY',
    ],
  },
  {
    code: 'REPORTS:EXPORT',
    domain: 'Reports',
    name: 'Export reports',
    description: 'Export operational and financial reports.',
    actions: ['REPORTS:EXPORT'],
  },

  // 14. HR SELF-SERVICE (always own scope)
  {
    code: 'HR_SELF:VIEW',
    domain: 'HR Self-Service',
    name: 'Personal workspace (profile, attendance, payslip, chat, notifications)',
    description: 'View own HR profile, attendance, schedule, leave balances, payslips, announcements, chat, and notifications.',
    ownOnly: true,
    actions: [
      'HR_EMPLOYEES:READ_SELF', 'HR_EMPLOYEES:READ_AVATAR_SELF', 'HR_EMPLOYEES:UPDATE_PERSONAL_SELF', 'HR_EMPLOYEES:UPLOAD_AVATAR_SELF',
      'HR_ATTENDANCE:READ_SELF', 'HR_ATTENDANCE:CHECK_IN', 'HR_ATTENDANCE:CHECK_OUT',
      'HR_SCHEDULE:READ_SELF', 'HR_LEAVE:READ_SELF', 'HR_LEAVE_BALANCES:READ_SELF',
      'HR_OVERTIME:READ_SELF', 'HR_PAYROLL:READ_SELF', 'HR_ANNOUNCEMENTS:READ_SELF',
      'WORK_SCORES:READ_SELF', 'WORK_SCORES:SUMMARIZE_SELF',
      'NOTIFICATIONS:READ_SELF', 'NOTIFICATIONS:MARK_READ_SELF', 'NOTIFICATIONS:MARK_ALL_READ_SELF',
      'CHAT:LIST_CONVERSATIONS', 'CHAT:CREATE_CONVERSATION', 'CHAT:READ_MESSAGES', 'CHAT:SEND_MESSAGE',
      'CHAT:MARK_READ', 'CHAT:LIST_PARTICIPANTS', 'CHAT:READ_PRESENCE',
      'TEAMS:READ_OAUTH_STATUS', 'TEAMS:START_OAUTH', 'TEAMS:LINK_ACCOUNT', 'TEAMS:SYNC_CONVERSATION',
    ],
  },
  {
    code: 'HR_SELF:SUBMIT_REQUESTS',
    domain: 'HR Self-Service',
    name: 'Submit leave & overtime requests',
    description: 'Create, preview, attach files to, update, and cancel own leave and overtime requests.',
    ownOnly: true,
    actions: [
      'HR_LEAVE:CREATE_SELF', 'HR_LEAVE:PREVIEW_SELF', 'HR_LEAVE:UPDATE_SELF', 'HR_LEAVE:ATTACH_SELF', 'HR_LEAVE:CANCEL_SELF',
      'HR_OVERTIME:CREATE_SELF', 'HR_OVERTIME:UPDATE_SELF', 'HR_OVERTIME:CANCEL_SELF',
    ],
  },

  // 15. HR ADMIN & TEAM MANAGEMENT
  {
    code: 'HR_ADMIN:VIEW_STAFF',
    domain: 'HR Management',
    name: 'View staff & HR dashboard',
    description: 'View HR dashboard, employee directory, avatars, leave, overtime, attendance, and announcements.',
    actions: [
      'HR_DASHBOARD:READ', 'HR_EMPLOYEES:LIST', 'HR_EMPLOYEES:READ', 'HR_EMPLOYEES:READ_AVATAR',
      'HR_ATTENDANCE:READ', 'HR_LEAVE:READ', 'HR_LEAVE_BALANCES:READ', 'HR_OVERTIME:READ',
      'HR_ANNOUNCEMENTS:READ', 'HR_HOLIDAYS:READ', 'HR_LOCATIONS:READ', 'HR_SHIFTS:READ',
      'HR_SHIFT_ASSIGNMENTS:READ', 'HR_CALENDAR_OVERRIDES:READ', 'HR_SATURDAY_ROTATION:READ',
      'DEPARTMENTS:LIST', 'DEPARTMENTS:READ', 'TEAMS:LIST', 'TEAMS:READ', 'TEAM_MEMBERS:LIST',
    ],
  },
  {
    code: 'HR_ADMIN:MANAGE_STAFF',
    domain: 'HR Management',
    name: 'Manage employee profiles & provisioning',
    description: 'Create, import, update, delete/restore employees, sensitive HR fields, and provision accounts.',
    actions: [
      'HR_EMPLOYEES:CREATE', 'HR_EMPLOYEES:UPDATE', 'HR_EMPLOYEES:DELETE', 'HR_EMPLOYEES:RESTORE',
      'HR_EMPLOYEES:LIST_DELETED', 'HR_EMPLOYEES:UPLOAD_AVATAR',
      'HR_IDENTITY:READ', 'HR_IDENTITY:UPDATE', 'HR_BANK:READ', 'HR_BANK:UPDATE',
      'HR_COMPENSATION:READ', 'HR_COMPENSATION:UPDATE',
      'HR_STAFF:LIST_ASSIGNABLE_ROLES', 'HR_STAFF:PROVISION',
      'HR_ANNOUNCEMENTS:CREATE', 'HR_ANNOUNCEMENTS:UPDATE', 'HR_ANNOUNCEMENTS:PUBLISH', 'HR_ANNOUNCEMENTS:DELETE',
    ],
  },
  {
    code: 'HR_ADMIN:APPROVE_REQUESTS',
    domain: 'HR Management',
    name: 'Approve leave & overtime requests',
    description: 'Approve, reject, request changes, refund, or cancel team/department leave and overtime requests.',
    actions: [
      'HR_LEAVE:READ', 'HR_LEAVE:APPROVE', 'HR_LEAVE:REJECT', 'HR_LEAVE:REFUND', 'HR_LEAVE:CANCEL',
      'HR_OVERTIME:READ', 'HR_OVERTIME:APPROVE', 'HR_OVERTIME:REJECT',
    ],
  },
  {
    code: 'HR_ADMIN:MANAGE_ATTENDANCE',
    domain: 'HR Management',
    name: 'Manage attendance, shifts & leave balances',
    description: 'Adjust attendance, sync devices, manage shifts, holidays, rotations, and leave balances.',
    actions: [
      'HR_ATTENDANCE:ADJUST', 'HR_ATTENDANCE:CREATE_MANUAL', 'HR_ATTENDANCE:DELETE',
      'ATTENDANCE_DEVICES:READ_STATUS', 'ATTENDANCE_DEVICES:RUN', 'ATTENDANCE_DEVICES:CANCEL', 'ATTENDANCE_DEVICES:UPDATE_SCHEDULE',
      'ATTENDANCE_SYNC:READ_STATUS', 'ATTENDANCE_SYNC:RUN',
      'HR_LEAVE_BALANCES:ACCRUE', 'HR_LEAVE_BALANCES:ADJUST', 'HR_LEAVE_BALANCES:CARRY_OVER',
      'HR_LEAVE_BALANCES:RESET', 'HR_LEAVE_BALANCES:SET',
      'HR_HOLIDAYS:CREATE', 'HR_HOLIDAYS:UPDATE', 'HR_HOLIDAYS:DELETE', 'HR_HOLIDAYS:IMPORT',
      'HR_LOCATIONS:CREATE', 'HR_LOCATIONS:UPDATE',
      'HR_SHIFTS:CREATE', 'HR_SHIFTS:UPDATE',
      'HR_SHIFT_ASSIGNMENTS:CREATE', 'HR_SHIFT_ASSIGNMENTS:UPDATE',
      'HR_CALENDAR_OVERRIDES:CREATE', 'HR_CALENDAR_OVERRIDES:UPDATE',
      'HR_SATURDAY_ROTATION:CREATE', 'HR_SATURDAY_ROTATION:UPDATE', 'HR_SATURDAY_ROTATION:DELETE',
      'HR_SATURDAY_ROTATION:DELETE_TEAM', 'HR_SATURDAY_ROTATION:GENERATE',
    ],
  },
  {
    code: 'HR_ADMIN:MANAGE_PAYROLL',
    domain: 'HR Management',
    name: 'Manage payroll runs & adjustments',
    description: 'Run, review, adjust, finalize, pay, email, and export payroll.',
    globalOnly: true,
    actions: [
      'HR_PAYROLL:LIST_RUNS', 'HR_PAYROLL:READ_RUN', 'HR_PAYROLL:LIST_RESULTS', 'HR_PAYROLL:READ_RESULT',
      'HR_PAYROLL:RUN', 'HR_PAYROLL:FINALIZE', 'HR_PAYROLL:PAY', 'HR_PAYROLL:EMAIL', 'HR_PAYROLL:EXPORT',
      'HR_PAYROLL_ADJUSTMENTS:READ', 'HR_PAYROLL_ADJUSTMENTS:CREATE', 'HR_PAYROLL_ADJUSTMENTS:CREATE_BULK',
      'HR_PAYROLL_ADJUSTMENTS:UPDATE', 'HR_PAYROLL_ADJUSTMENTS:CANCEL',
      'HR_PAYROLL_SETTINGS:READ', 'HR_PAYROLL_SETTINGS:UPDATE',
      'HR_COMPENSATION:READ', 'HR_BANK:READ', 'ACCOUNTS:READ_OPERATING_COST', 'ACCOUNTS:UPDATE_OPERATING_COST',
    ],
  },

  // 16. SYSTEM & ACCESS CONTROL
  {
    code: 'SYSTEM_ADMIN:MANAGE_ORG',
    domain: 'System & Access',
    name: 'Manage departments & teams',
    description: 'Create/update departments, teams, team members, leaders, and Teams integration.',
    actions: [
      'DEPARTMENTS:LIST', 'DEPARTMENTS:READ', 'DEPARTMENTS:CREATE', 'DEPARTMENTS:UPDATE',
      'TEAMS:LIST', 'TEAMS:READ', 'TEAMS:CREATE', 'TEAMS:UPDATE', 'TEAMS:READ_STATUS', 'TEAMS:ENSURE_SUBSCRIPTION',
      'TEAM_MEMBERS:LIST', 'TEAM_MEMBERS:LIST_CANDIDATES', 'TEAM_MEMBERS:ADD', 'TEAM_MEMBERS:REMOVE',
      'TEAM_MEMBERS:ASSIGN_LEADER', 'TEAM_MEMBERS:REVOKE_LEADER',
    ],
  },
  {
    code: 'SYSTEM_ADMIN:MANAGE_ACCOUNTS',
    domain: 'System & Access',
    name: 'Manage accounts & user access',
    description: 'Create/edit/archive accounts, reset passwords, revoke sessions, and assign user access.',
    globalOnly: true,
    actions: [
      'ACCOUNTS:LIST', 'ACCOUNTS:READ', 'ACCOUNTS:CREATE', 'ACCOUNTS:CHANGE_EMAIL', 'ACCOUNTS:CHANGE_STATUS',
      'ACCOUNTS:ARCHIVE', 'ACCOUNTS:RESET_PASSWORD', 'ACCOUNTS:REVOKE_SESSIONS',
      'ACCOUNTS:READ_OPERATING_COST', 'ACCOUNTS:UPDATE_OPERATING_COST',
      'ACCESS_ASSIGNMENTS:READ', 'ACCESS_ASSIGNMENTS:GRANT', 'ACCESS_ASSIGNMENTS:UPDATE',
      'ACCESS_ASSIGNMENTS:REVOKE', 'ACCESS_ASSIGNMENTS:REPLACE_GLOBAL',
      'ACCESS_ASSIGNMENTS:BULK_REPLACE_GLOBAL', 'ACCESS_ASSIGNMENTS:BULK_REVOKE_GLOBAL',
    ],
  },
  {
    code: 'SYSTEM_ADMIN:MANAGE_ROLES',
    domain: 'System & Access',
    name: 'Manage roles, permissions & scopes',
    description: 'Manage roles, permissions catalog, scopes, and scoped role permissions.',
    globalOnly: true,
    actions: [
      'ROLES:READ', 'ROLES:CREATE', 'ROLES:UPDATE_METADATA', 'ROLES:DELETE',
      'ROLES:GRANT_PERMISSION', 'ROLES:REVOKE_PERMISSION',
      'PERMISSIONS:READ', 'PERMISSIONS:CREATE', 'PERMISSIONS:UPDATE_METADATA', 'PERMISSIONS:DELETE',
      'SCOPES:READ', 'SCOPES:CREATE', 'SCOPES:UPDATE', 'SCOPES:DEACTIVATE',
      'SCOPED_ROLES:READ', 'SCOPED_ROLES:SET_PERMISSIONS',
    ],
  },
  {
    code: 'SYSTEM_ADMIN:VIEW_AUDIT',
    domain: 'System & Access',
    name: 'View & export audit logs',
    description: 'View audit events, details, personal data in audit, and export logs.',
    globalOnly: true,
    actions: ['AUDIT:READ', 'AUDIT:READ_DETAIL', 'AUDIT:READ_PERSONAL_DATA', 'AUDIT:EXPORT'],
  },
  {
    code: 'SYSTEM_ADMIN:VIEW_MONITORING',
    domain: 'System & Access',
    name: 'View system monitoring & health',
    description: 'View runtime metrics, index usage, account counts, health, and system logs.',
    globalOnly: true,
    actions: [
      'SYSTEM:READ_ACCOUNT_COUNTS', 'SYSTEM:READ_HEALTH', 'SYSTEM:READ_INDEX_USAGE',
      'SYSTEM:READ_LOGS', 'SYSTEM:READ_RUNTIME_METRICS',
    ],
  },
]);

const CAPABILITY_BY_CODE = new Map(RBAC_CAPABILITIES.map((cap) => [cap.code, cap]));
const CAPABILITY_CODES = Object.freeze(RBAC_CAPABILITIES.map((cap) => cap.code));

function expandCapabilityCodes(codes = []) {
  const expanded = new Set();
  for (const code of codes || []) {
    if (!code) continue;
    expanded.add(code);
    const cap = CAPABILITY_BY_CODE.get(code);
    if (cap) {
      for (const action of cap.actions) expanded.add(action);
    }
  }
  return [...expanded];
}

function isCapabilityCode(code) {
  return CAPABILITY_BY_CODE.has(code);
}

function isCapabilityGlobalOnly(code) {
  return CAPABILITY_BY_CODE.get(code)?.globalOnly === true;
}

function isCapabilityOwnOnly(code) {
  return CAPABILITY_BY_CODE.get(code)?.ownOnly === true;
}

module.exports = {
  RBAC_CAPABILITIES,
  CAPABILITY_BY_CODE,
  CAPABILITY_CODES,
  expandCapabilityCodes,
  isCapabilityCode,
  isCapabilityGlobalOnly,
  isCapabilityOwnOnly,
};
