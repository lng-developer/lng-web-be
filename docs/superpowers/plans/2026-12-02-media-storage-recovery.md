# Media storage and recovery implementation plan

**Goal:** Keep original customer and production files in Wasabi, serve suitable previews from Cloudinary, and safely recover order images from 1 December 2026.

**Architecture:** Reuse media public ports and existing Wasabi/Cloudinary adapters. Save ZIP originals, keep preview access scoped, and recover only eligible historical references with source and concurrency checks. Preserve manual listing overrides and report failures without discarding existing references.

## Work

- [ ] Verify Wasabi read/write and implement bounded-memory uploads with cleanup and tests.
- [ ] Route original files to Wasabi and listing previews to Cloudinary; test existing callers and authorization.
- [ ] Preserve ZIP originals and make extraction use stored ZIPs; test success and failure paths.
- [ ] Design authenticated customization previews, including access checks and compatibility with existing clients.
- [ ] Build and test resumable, narrowly scoped recovery for listings and customization; validate source bytes, preserve manual edits, and handle partial failures.
- [ ] Run affected tests and architecture checks, inspect the diff, create a PR against develop, and wait for the repository-required confirmation before merge.
- [ ] After release approval, verify both storage providers and perform the requested recovery on production with counts and failure reporting.
