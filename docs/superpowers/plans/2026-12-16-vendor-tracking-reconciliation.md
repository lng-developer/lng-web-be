# Vendor tracking reconciliation implementation plan

**Goal** Allow an operator to import a label before an API vendor responds, then review a changed number in Tracking Center before uploading again.

**Architecture** Keep the vendor identity on the shipment. The existing poll lease and submission guard protect a versioned write. The existing Amazon command transaction protects uploads. No new queue or automatic upload.

**Tech stack** Node.js, Mongoose, BullMQ, Jest, React, Ant Design, Vitest.

**Spec** See the manual vendor tracking section of docs/shipment/SHIPMENT_API.md.

1. Add failing cases for scoped import, vendor discovery, delayed confirmation, unchanged and changed codes, history, upload races and UI labels.
2. Extend the manual preview and guarded write to support empty API shipments. Mark only these imports as awaiting vendor tracking.
3. Keep those records discoverable. Reconcile a real vendor code once, retaining the worker response during an in-flight Amazon command. Atomically update shipment, history, audit and workbench.
4. Protect command creation against stale numbers. Expose the pending change on the tracking order and allow an explicit second upload.
5. Verify affected backend and frontend suites, then exercise isolated local fixtures without sending live vendor or Amazon requests.
