# Từ đơn hàng đến giao vận

Audit tĩnh tại `34393df4`. Cột hiện tại mô tả điều kiện **ở router**. Service còn kiểm tra đối tượng và trạng thái. Cột đề xuất liệt kê các quyền độc lập theo thứ tự thao tác. Các đường dẫn tìm kiếm dùng `registerSearchRoute` phải áp dụng cùng chính sách cho mọi phương thức. Giữ health check tối giản ngoài RBAC. Các ca kiểm thử dưới đây là tiêu chí nghiệm thu, chưa chạy trên dữ liệu thật.

Khi xuất dữ liệu, cần cả quyền xuất và quyền liệt kê tương ứng trong cùng phạm vi. Với báo cáo QC, quyền nguồn là `PRODUCTION:READ_QUEUE`. Các nhánh phụ thuộc dữ liệu đầu vào như QC, gửi thử hay gửi thật phải được kiểm tra trong service sau khi xác thực payload. Không cho người gọi tự chọn quyền dùng để kiểm tra.

## 1. Order · /orders

Nguồn `src/modules/order/routes/index.js`. R là `ORDERS:READ` hoặc `ORDERS:WRITE`. W là `ORDERS:WRITE`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| Danh sách, summary, workbench | R | `ORDERS:LIST` |
| Chi tiết, expanded, items, workbench/details | R | `ORDERS:READ`. Chỉ hiện thông tin người mua và địa chỉ khi có thêm `ORDERS:READ_PII` |
| Timeline đơn/item | R | `ORDERS:READ_TIMELINE` |
| export.csv | R | `ORDERS:EXPORT` và quyền đọc tương ứng với cột, kể cả PII |
| Buyer, shipping-address, shipping-service | W | `ORDERS:UPDATE_BUYER`, `ORDERS:UPDATE_ADDRESS`, `ORDERS:UPDATE_SHIPPING_SERVICE` |
| Validate-address, override-address | W | `ORDERS:VALIDATE_ADDRESS`, `ORDERS:OVERRIDE_ADDRESS` |
| Quantity, Seller Note (cs-note) | W | `ORDERS:UPDATE_QUANTITY`, `ORDERS:UPDATE_CS_NOTE` |
| Đọc case, thêm comment | R, W | `ORDER_CASES:READ`, `ORDER_CASES:COMMENT` |
| Tạo, sửa, resolve, cancel case | `ORDERS:CASE_MANAGE` | `ORDER_CASES:CREATE`, `ORDER_CASES:UPDATE`, `ORDER_CASES:RESOLVE`, `ORDER_CASES:CANCEL` |
| Replacement item, replacement cả đơn, hủy item | `ORDERS:CASE_MANAGE` | `ORDERS:REPLACE_ITEM`, `ORDERS:REPLACE_ORDER`, `ORDERS:CANCEL_ITEM` |
| Vendor-rematch-recovery | `ORDERS:FULFILL` | `ORDERS:RECOVER_VENDOR_MATCH` |
| Đọc recheck job | R hoặc `MAPPING:WRITE` | `ORDERS:READ_RECHECK_JOB` theo shop và người yêu cầu |

**Điểm cần sửa trước.** `src/modules/auth/middlewares/authorization.js:14-25,156-172` gom quyền ở các scope đang hiệu lực. Tuy nhiên `src/modules/order/services/orderCase.service.js:82-89,151-155,238-240` lại kiểm tra quyền ghi đơn. Cần truyền đúng hành động đến bộ kiểm tra đơn gốc thay vì yêu cầu thêm W. Ca âm quan trọng là có CASE_MANAGE ở shop A và W ở shop B nhưng không được resolve case B. Ca dương là chỉ có RESOLVE ở B vẫn giải quyết được case B, chỉ nhận lại kết quả tối thiểu.

Áp dụng cùng điều kiện cho danh sách, thống kê, xuất và ghi theo ID. Bảo toàn giới hạn theo SKU của seller, nhân viên được giao và thành viên team trong `src/modules/order/services/orderAccess.service.js:53-119,157-177`. Đơn có nhiều seller không để lộ item khác. Thao tác tác động cả đơn cần quyền trên toàn đơn. Khi nhập đơn, hệ thống lấy mã seller từ SKU từng mặt hàng và lưu các tài khoản khớp hồ sơ nhân viên. Nếu không khớp, kiểm tra SKU và hồ sơ trước khi chạy lại đối soát seller. Việc dựng lại dữ liệu hiển thị được xử lý nội bộ.

### Đánh giá thao tác trên màn hình đơn hàng

Khi đổi SKU qua mapping, hệ thống cập nhật SKU và danh sách tài khoản của toàn đơn trong cùng giao dịch. Mã không có hồ sơ tương ứng không đóng góp tài khoản. Nếu truy vấn HR gặp lỗi, giao dịch được hoàn tác. Khi chạy lại job sau lỗi dựng dữ liệu hiển thị, hệ thống đọc lại SKU hiện tại của tất cả mặt hàng.

| Thao tác | Quyết định và lý do |
|---|---|
| Gán seller thủ công, dựng lại màn hình | Đã bỏ nút và API công khai. Import và cập nhật SKU chịu trách nhiệm gán seller. Hệ thống tự dựng lại dữ liệu khi cần. |
| Xem chi tiết, lịch sử, tải CSV | Giữ riêng quyền xem, xuất và đọc thông tin cá nhân. |
| Sửa thông tin khách, địa chỉ, vận chuyển, số lượng, ghi chú | Giữ quyền độc lập cho từng trường nghiệp vụ. Tách quyền kiểm tra địa chỉ và quyền cho phép bỏ qua lỗi. |
| Quản lý case | Giữ riêng quyền đọc, bình luận, tạo, sửa, giải quyết và hủy. |
| Replace, Cancel | Giữ riêng tạo đơn thay thế từng mặt hàng, thay thế cả đơn và hủy mặt hàng. Hủy nội bộ không tự hủy ở nhà cung cấp. |
| Recheck mapping | Dùng `FULFILLMENT_PLANS:RECHECK` để tính lại phương án sau khi sửa SKU, listing hoặc cấu hình vendor. Tác vụ này không yêu cầu tạo task sản xuất. |
| Recheck production | Dùng `PRODUCTION:RECHECK` khi mapping đã READY và cần tạo hoặc xử lý lại task. Quyền này độc lập với quyền kiểm tra mapping. |
| Chuyển sang FULFILLMENT_READY | BE kiểm tra điều kiện trong luồng mapping và tự chuyển trạng thái khi đủ điều kiện. Không có thao tác thủ công hay quyền riêng. |
| Khôi phục mapping sau khi gửi vendor | Chỉ nên cấp cho người xử lý ngoại lệ vì có thể ảnh hưởng đơn đã gửi. |

Job người dùng phải kiểm lại quyền lúc chạy vì `src/modules/order/services/orderRecheckJob.service.js:102-116` có nhánh dựng ngữ cảnh hệ thống.

## 2. Customization · /customizations

Nguồn `src/modules/customization/routes/index.js:7-25`, `src/modules/customization/services/customizationPayload.service.js:86-97,193-196,342-419,460-462`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| List và summary, xem payload theo ID hoặc item | `ORDERS:READ` | `CUSTOMIZATIONS:LIST`, `CUSTOMIZATIONS:READ`. Tách nội dung gốc bằng `CUSTOMIZATIONS:READ_RAW` |
| Download-assets từ nguồn, inspect-zip, extract-zip-images | `ORDERS:WRITE` | `CUSTOMIZATIONS:FETCH_ASSETS`, `CUSTOMIZATIONS:INSPECT_ZIP`, `CUSTOMIZATIONS:EXTRACT_IMAGES` |
| Pending, needs-review, failed, parsed, retry | `ORDERS:WRITE` | `CUSTOMIZATIONS:CREATE_PENDING`, `CUSTOMIZATIONS:REQUEST_REVIEW`, `CUSTOMIZATIONS:MARK_FAILED`, `CUSTOMIZATIONS:MARK_PARSED`, `CUSTOMIZATIONS:RETRY` |

Lấy shop từ item và đối chiếu payload qua public port. Không tin shop từ body. Đồng bộ các điểm kiểm tra trong `src/modules/customization/services/customizationAssetDownload.service.js:188` và `src/modules/customization/services/customizationZipInspect.service.js:652,763`. Từ chối ghi trạng thái khi chỉ có RETRY và từ chối đọc ảnh qua Media khi không thấy payload gốc. Import tự động dùng danh tính dịch vụ riêng.

## 3. Design · /design

Nguồn `src/modules/design/routes/index.js:15-35,49-271`. Trong cột hiện tại, các tên viết gọn mang tiền tố `DESIGN:`. R gồm READ, WRITE, WORK hoặc REVIEW. P gồm R hoặc PSD_REQUEST.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| Tasks, summary và ASIN, chi tiết và submissions | P | `DESIGN:LIST`, `DESIGN:READ`, `DESIGN:READ_SUBMISSIONS` |
| Assignees, workload, score-summary và submission-scores | R | `DESIGN:LIST_ASSIGNEES`, `DESIGN:READ_WORKLOAD`, `DESIGN:READ_SCORES` |
| Files, psd-files | P | `DESIGN:LIST_FILES`, `DESIGN:LIST_PSD` |
| Export tasks, files, PSD CSV/XLSX | R, P, P | `DESIGN:EXPORT_TASKS`, `DESIGN:EXPORT_FILES`, `DESIGN:EXPORT_PSD` |
| Tạo task, tạo PSD từ listing, thay PSD | WRITE | `DESIGN:CREATE`, `DESIGN:REQUEST_PSD`, `DESIGN:REPLACE_PSD` |
| Giao đơn lẻ, giao hàng loạt | WRITE | `DESIGN:ASSIGN`, thêm `DESIGN:BULK_ASSIGN` cho cả lô |
| Upload, start, submit | WRITE hoặc WORK | `DESIGN:UPLOAD_ASSET`, `DESIGN:START`, `DESIGN:SUBMIT` |
| Priority, approve, reject | WRITE, REVIEW hoặc PSD_REQUEST | `DESIGN:UPDATE_PRIORITY`, `DESIGN:APPROVE`, `DESIGN:REJECT` |
| Reopen, score override, score void | WRITE hoặc REVIEW | `DESIGN:REOPEN`, `DESIGN:OVERRIDE_SCORE`, `DESIGN:VOID_SCORE` |
| Cancel, xóa task, xóa submission | WRITE | `DESIGN:CANCEL`, `DESIGN:DELETE`, `DESIGN:DELETE_SUBMISSION` |

Giữ điều kiện người được giao khi làm việc. Quyền đọc yêu cầu PSD của mình hoặc team phải kèm quan hệ requester, loại task và phạm vi listing. Tách quyền duyệt khỏi quyền yêu cầu. Chặn tự duyệt bản nộp, duyệt xong vẫn không được sửa điểm nếu thiếu quyền. Xem `src/modules/design/services/designTask.service.js:157-229`, `src/modules/design/services/designSubmissionScore.service.js:55-74`.

## 4. Production · /production

Nguồn `src/modules/production/routes/index.js:27-41,47-248`. W là `PRODUCTION:WRITE`. R gồm W, READ, SCALE_WORK, SCALE_ASSIGN, QC_REVIEW của Production hoặc WORK, REVIEW của Design.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| Tasks và summary, queue-summary, chi tiết theo task/item, assignees scale | R | `PRODUCTION:LIST`, `PRODUCTION:READ_QUEUE`, `PRODUCTION:READ`, `PRODUCTION:LIST_ASSIGNEES` |
| Export CSV, QC export | R | `PRODUCTION:EXPORT`, `PRODUCTION:EXPORT_QC` |
| Assign design, bulk assign design | W hoặc `DESIGN:REVIEW` | `PRODUCTION:ASSIGN_DESIGN`. Lô cần thêm `PRODUCTION:BULK_ASSIGN` |
| Claim | W hoặc `DESIGN:WORK` | `PRODUCTION:CLAIM` |
| Design-note | W | `PRODUCTION:UPDATE_DESIGN_NOTE` |
| Recheck item, recheck PSD blocked | W | `PRODUCTION:RECHECK`, `PRODUCTION:RECHECK_BLOCKED_PSD` |
| Thêm, xóa file check, gắn output qua file/asset, nộp QC | W, `PRODUCTION:SCALE_WORK` hoặc `DESIGN:WORK` | `PRODUCTION:ADD_FILE_CHECK`, `PRODUCTION:REMOVE_FILE_CHECK`, `PRODUCTION:ATTACH_OUTPUT`, `PRODUCTION:SUBMIT_QC`. Tạo check kèm output cần cả hai quyền |
| QC pass, reject | W hoặc `PRODUCTION:QC_REVIEW` | `PRODUCTION:PASS_QC`, `PRODUCTION:REJECT_QC` theo từng quyết định, kể cả từng file |
| Sent-to-vendor, bulk-push-vendor | W | `PRODUCTION:MARK_SENT`, thêm `PRODUCTION:BULK_MARK_SENT` cho cả lô |

**Ưu tiên cao.** Trong `src/modules/production/services/productionTask.service.js:251-257,330-333,389-390`, nhánh duyệt và đọc QC nhận quyền thuộc bất kỳ team nào mà chưa so khớp team của task tại bước này. Bắt buộc chứng minh task thuộc hàng đợi team được cấp, từ chối khi không xác định được. Kiểm thử reviewer A không đọc hoặc duyệt task B, người scale không tự duyệt. QC pass đặt `qcDispatch` (3081-3093). Cho phép tự gửi chỉ theo chính sách dịch vụ riêng theo shop và vendor. Khi thiếu chính sách, giữ trạng thái chờ người có quyền gửi. Bulk push gọi markSentToVendor (3160-3236), phải xác minh submission liên kết cho từng task.

## 5. VendorSubmission · /vendor-submissions

Nguồn `src/modules/vendorSubmission/routes/index.js:9-119`. R và W là `VENDOR_SUBMISSIONS:READ` và `VENDOR_SUBMISSIONS:WRITE`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| List và summary, detail, export.csv, payload-preview | R | `VENDOR_SUBMISSIONS:LIST`, `VENDOR_SUBMISSIONS:READ`, `VENDOR_SUBMISSIONS:EXPORT`, `VENDOR_SUBMISSIONS:PREVIEW_PAYLOAD` |
| From-production-tasks, recheck một task hoặc nhiều task sẵn sàng | W | `VENDOR_SUBMISSIONS:CREATE` cho cả tạo và recheck có thể tạo, thêm `VENDOR_SUBMISSIONS:BULK_CREATE` khi chạy hàng loạt |
| Submit thử, gửi thật, place | W | `VENDOR_SUBMISSIONS:SIMULATE`, `VENDOR_SUBMISSIONS:SUBMIT`, `VENDOR_SUBMISSIONS:PLACE` |
| Mark-submitted, mark-failed, reconcile, retry, cancel | W | `VENDOR_SUBMISSIONS:MARK_SUBMITTED`, `VENDOR_SUBMISSIONS:MARK_FAILED`, `VENDOR_SUBMISSIONS:RECONCILE`, `VENDOR_SUBMISSIONS:RETRY`, `VENDOR_SUBMISSIONS:CANCEL` |

Kiểm tra shop của mọi task và phần tử gộp trước khi gọi vendor. `retry` với `resend=true` cần thêm SUBMIT trước khi thay trạng thái. SIMULATE không cho gửi thật, SUBMIT không cho PLACE. Kiểm cả luồng tự động sau QC. Xem `src/modules/vendorSubmission/services/vendorSubmission.service.js:632-637,677-729,898-935,1273-1320,1605-1644,1667-1673`.

## 6. Shipment · /shipments

Nguồn `src/modules/shipment/routes/index.js:12-161`, alias `src/modules/index.js:67-71`. R và W là `SHIPMENTS:READ` và `SHIPMENTS:WRITE`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| List và summary, detail theo ID/item, export | R | `SHIPMENTS:LIST`, `SHIPMENTS:READ`, `SHIPMENTS:EXPORT` |
| Options/preview/XLSX thủ công, áp dụng thủ công, sửa tracking | W | `SHIPMENTS:PREVIEW_TRACKING`, `SHIPMENTS:APPLY_MANUAL_TRACKING`, `SHIPMENTS:UPDATE_TRACKING` |
| Tạo từ submission, cập nhật xác nhận marketplace, sửa status | W | `SHIPMENTS:CREATE`, `SHIPMENTS:UPDATE_CONFIRMATION`, `SHIPMENTS:UPDATE_STATUS` |
| Recheck shipment, recheck vendor, recheck-selected và recheck-submitted | W | `SHIPMENTS:RECHECK`, `SHIPMENTS:RECHECK_VENDOR`. Lô cần thêm `SHIPMENTS:BULK_RECHECK` |
| Tracking-sync/config GET, PATCH và tracking-sync/run | W | `SHIPMENTS:READ_SYNC_CONFIG`, `SHIPMENTS:UPDATE_SYNC_CONFIG`, `SHIPMENTS:RUN_SYNC` global |
| Vendor-webhooks/logs | R hoặc W | `SHIPMENTS:READ_WEBHOOK_LOGS` theo shop, che dữ liệu nhạy cảm |
| Verify và receive webhook theo provider | Ngoài đăng nhập người dùng | Xác thực nhà cung cấp và chống phát lại, cùng chính sách tại cả hai đường dẫn |

**Ưu tiên cao.** Quyền W của một shop có thể qua middleware ANY. `src/modules/shipment/controllers/shipment.controller.js:152-168` áp cấu hình cho scheduler và `src/modules/shipment/services/trackingSyncConfig.service.js:28-56` ghi cấu hình DEFAULT, không kiểm tra grant global ở bước này. Kiểm thử người chỉ sửa tracking của một shop không thể thay lịch hoặc chạy đồng bộ chung. Với cập nhật từng lô, kiểm tra từng shipment trước mọi tác động như các điểm kiểm tra ở `src/modules/shipment/services/shipment.service.js:1320-1342`.

## 7. Fulfillment · /fulfillment

Nguồn `src/modules/fulfillment/routes/index.js:9-19`, `src/modules/shipment/public.js:11-18`, `src/modules/vendorSubmission/public.js:10`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| Orders | `VENDOR_SUBMISSIONS:READ`, `SHIPMENTS:READ` hoặc `SHIPMENTS:WRITE` | `FULFILLMENT:LIST` và quyền LIST của từng nguồn được hiển thị |
| Pending-tracking/shipment-ids | `SHIPMENTS:WRITE` | `FULFILLMENT:LIST_PENDING` và `SHIPMENTS:LIST` |
| Tạo job, xem trạng thái | `SHIPMENTS:WRITE` | `SHIPMENTS:RECHECK` và `SHIPMENTS:BULK_RECHECK` khi chạy lô, `FULFILLMENT:READ_JOB` khi xem job của mình |

Giữ lọc seller, scope từng nguồn và giao với tập shop được phép thực thi ở `src/modules/fulfillment/services/fulfillmentOrder.service.js:13-29,145-155,205-218`. Không để snapshot hoặc kết quả tìm kiếm lộ submission shop A khi chỉ đọc shipment A và submission B. Duy trì kiểm tra owner và nạp lại account trong `src/modules/fulfillment/services/trackingRecheckJob.service.js:50-78`. Thu hồi quyền trước lúc worker chạy phải chặn tác động tương ứng.

## 8. Media · /media

Nguồn `src/modules/media/routes/index.js:14-17,36-98`.

| Thao tác | Hiện tại | Đề xuất |
|---|---|---|
| Upload policy, upload và toàn bộ vòng đời multipart | `MEDIA:WRITE`, `PRODUCTION:WRITE`, `DESIGN:WORK` hoặc `CHAT:WRITE` | `MEDIA:UPLOAD` kèm quyền gắn file vào đối tượng đích. Ràng buộc cùng người tạo phiên, mục đích và chủ sở hữu |
| List assets | `MEDIA:READ` global | `MEDIA:LIST` chỉ trong phạm vi có thể đọc |
| Metadata, download | Đăng nhập và kiểm tra trong service | `MEDIA:READ`, `MEDIA:DOWNLOAD` độc lập, đều cần quyền truy cập đối tượng gốc |
| Public download | Không đăng nhập | Chỉ file được công bố rõ ràng hoặc URL ký có hạn, ràng buộc asset và mục đích. Thao tác công bố cần `MEDIA:PUBLISH` |

`src/modules/media/services/mediaAsset.service.js:517-580` có ngoại lệ cho seller, chat, PSD, task được giao và file customization thiếu shop. Nhánh thiếu shop nhận `ORDERS:READ` ở bất kỳ scope nào. Nếu không xác định được chủ sở hữu thì từ chối. Đường công khai kiểm tra cờ privateStorage và có nhánh dự phòng đọc file trực tiếp ở `src/modules/media/services/mediaAsset.service.js:633-649`, `src/modules/media/controllers/mediaAsset.controller.js:118-140`. Kiểm thử file riêng không tải được qua redirect, JSON URL, stream, hay URL trong DTO khác. Người tải file chat không được dùng phiên đó để gắn output sản xuất.
