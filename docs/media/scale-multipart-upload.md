# Scale output multipart upload

Scale clients read authenticated GET /api/media/upload-policy before upload. The
Wasabi maximum (WASABI_MAX_ASSET_BYTES, currently 2 GiB) and per-purpose extensions
are enforced by the same policy at initiation. PRINT_READY permits PSD, PNG,
JPG/JPEG and PDF; package purposes continue to permit PSD/ZIP/RAR.

Upload file parts using the existing Media multipart API, complete verification,
then attach the returned asset id using:

- PATCH /api/production/tasks/:taskId/file-checks/:fileCheckId/scaled-output-asset
- POST /api/production/tasks/:taskId/file-checks/manual/scaled-output-asset
  (mediaAssetId, slotKey, optional slotLabel)

Production binds a verified READY asset owned by the uploader to the task in the
same Mongo transaction as the mutable file-check update. Permissions, assignment,
address readiness and QC locking remain enforced. The old file endpoints remain
available for existing clients at MEDIA_UPLOAD_MAX_BYTES.

Deploy BE before FE. Verify browser CORS/ETag exposure with the existing Wasabi
multipart bucket setup, and smoke-test PNG/PDF, a large PSD and retry on a slow
connection before production acceptance. No live upload was performed by the
automated tests. A completed upload whose attachment fails remains a READY
asset; it is not deleted automatically because a response may have been lost
after a successful attachment.
