# Vận hành Auto Case

## Chuẩn bị

Giữ giao diện và các luồng kiểm tra blocker tương thích với nhiều Case trước khi bật ghi. Sao lưu dữ liệu và đối chiếu database, môi trường, shop và SHA đã kiểm thử. Dùng tài khoản Mongo chỉ đọc cho các bước xem trước. Các lệnh bên dưới chạy tại thư mục gốc backend. Thay SHOP_ID bằng ObjectId của shop cần kiểm tra.

- AUTO_CASE_MODE mặc định off. Các nhóm ADDRESS, VENDOR, TRACKING, AMAZON, REFUND, CANCELLATION có thể đặt riêng bằng AUTO_CASE_<GROUP>_MODE. Giá trị hợp lệ là off, shadow và live. Khi dừng ghi phải kiểm tra cả cờ từng nhóm.
- AUTO_CASE_SHOP_IDS chứa các ObjectId phân cách bằng dấu phẩy. Để trống áp dụng mọi shop. Khi thử nghiệm, chỉ định một shop. Khởi động lại các tiến trình đọc cấu hình sau khi đổi cờ.
- Kiểm tra index và các khóa SYSTEM mở trùng. Xem query plan cho truy vấn theo shipByDate, submittedAt và các bộ lọc Case trên dữ liệu phù hợp. Nếu có khóa trùng, điều tra lịch sử rồi xử lý theo quy trình được duyệt.

```sh
node src/modules/order/scripts/ensureAutoCaseIndexes.js --dry-run
```

Sau khi được phê duyệt tạo index, chạy lệnh sau trong cửa sổ bảo trì. Lệnh chỉ thêm index và collection lưu dấu thời gian bằng chứng. Không xóa index hiện có. Chạy lại chế độ đọc để xác minh.

```sh
node src/modules/order/scripts/ensureAutoCaseIndexes.js --apply
```

## Đối soát và backfill

Lệnh xem trước dùng shadow cho toàn bộ nhóm để định lượng tác động trước khi bật writer. Mỗi trang duyệt tối đa 500 đơn theo _id tăng dần. Chỉ truyền --manifest nếu muốn lưu bản duyệt mới. Tệp đã tồn tại sẽ được giữ nguyên. Dùng --cursor với nextCursor của trang trước và một tên tệp mới cho từng trang.

```sh
node src/modules/order/scripts/backfillAutoCases.js --dry-run --shop SHOP_ID --run-id qa-01 --limit 100 --manifest qa-01-page1.json
```

Kiểm tra counts, thay đổi blocker, nhiều item, độ lệch summary, REVIEW và legacyReview. Manifest chỉ chứa định danh nội bộ, phiên bản băm, kết quả dự kiến và số đếm. Không tự suy nguồn từ tiêu đề. Xử lý riêng những dòng thiếu bằng chứng. Bảo vệ tệp đã duyệt ở nơi hạn chế quyền ghi. Hash phát hiện thay đổi nội dung, không thay thế phê duyệt.

Chỉ chạy bước ghi sau khi duyệt chính xác manifest, môi trường, shop và run ID. Dùng Mongo replica set và Redis riêng của môi trường. Các nhóm có thay đổi Case phải ở live trong tiến trình CLI. Có thể giới hạn các cờ này trong tiến trình CLI và giữ ứng dụng ở shadow. Dừng writer cạnh tranh trong khi áp dụng. CLI kiểm tra lại từng đơn trong transaction, bỏ qua đơn đã thay đổi và tắt thông báo hàng loạt. Kiểm tra skipped, tạo bản xem trước mới khi có thay đổi và so lại kết quả sau khi chạy. Không dùng cùng tệp sang môi trường khác.

```sh
node src/modules/order/scripts/backfillAutoCases.js --apply --shop SHOP_ID --run-id qa-01 --manifest qa-01-page1.json
```

## Theo dõi và dừng

Quan sát ít nhất một vòng hạn tracking 15 phút và một vòng đối soát 60 phút ở shadow. Kiểm tra auto_case_scan_page, auto_case_scan_order_failed, order_tracking_case_failed và amazon_tracking_case_review. Đối chiếu wouldOpen, wouldResolve, wouldCancel, review, errors, incorrectBlocks, duplicateSuppressed và maxLagMs với dữ liệu nguồn. Khi bật live, chạy canary cho tracking và Amazon trước. Xác minh quyền shop, cảnh báo không chặn, callback lặp, Case tay, trường hợp nhiều kiện và không phát sinh lần gửi hàng hoặc upload mới. Kiểm tra sức khỏe API, worker và scheduler.

Dừng ghi ngay khi sai shop, đóng sai Case, chặn nhầm, phát sinh bản trùng hoặc outbound ngoài dự kiến. Đặt tất cả cờ liên quan về off, dừng CLI và giữ consumer đọc nhiều Case. Lệnh sau chỉ liệt kê Case do run tạo. Các Case đã thay đổi, đã đóng hoặc có comment chuyển sang review. Đối chiếu thêm timeline, audit và thao tác sau run. Chỉ đảo từng chuyển trạng thái sau khi được duyệt, giữ lịch sử và xác minh projection cùng blocker mỗi đơn.

```sh
node src/modules/order/scripts/planAutoCaseRollback.js --shop SHOP_ID --run-id qa-01 --limit 100
```
