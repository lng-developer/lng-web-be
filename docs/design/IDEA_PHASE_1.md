# Idea Task · Phase 1

Một Idea là một yêu cầu thiết kế của Seller và team kinh doanh. Seller gửi mô tả. Designer trong team nhận việc tải kết quả lên và hoàn tất. Seller có thể tải ngay toàn bộ file. Mỗi yêu cầu chỉ ghi điểm một lần, kể cả khi có nhiều file hoặc sau này dùng cho nhiều shop.

## Amazon Tasks và Etsy Tasks

Menu Idea Tasks có hai mục, Amazon Tasks và Etsy Tasks. Mở trực tiếp trang không kèm sàn sẽ vào Amazon. FE gửi `salesChannelCode` là `AMAZON` hoặc `ETSY` theo menu đang mở khi tạo, lấy danh sách và đếm yêu cầu. Seller không phải chọn lại sàn trong form.

Kênh được lưu khi tạo và không thay đổi khi sửa brief. Mỗi yêu cầu mới xuất hiện ở đúng sàn đã chọn. Idea cũ chưa có kênh vẫn hiển thị trong cả hai mục với cùng ID và điểm. Không cộng hai bộ đếm để tính tổng chung. Dùng API không lọc kênh để đếm mỗi yêu cầu một lần. Kênh không thay đổi quyền sở hữu của Seller và team, không yêu cầu shop hay listing.

## Seller tạo yêu cầu

- Dùng `GET /api/design/tasks/idea-options` để lấy team kinh doanh, team thiết kế và quyền tạo. Mỗi nhóm có một team hợp lệ thì tự chọn. Khi có nhiều lựa chọn, Seller chọn team tương ứng. Nếu thiếu cấu hình thì chặn tạo và báo cho người dùng.
- Gọi `POST /api/design/tasks` với nội dung tối thiểu như dưới đây. BE lấy Seller từ phiên đăng nhập, tạo tiêu đề từ mô tả và lưu hai team tại thời điểm gửi. Không bắt buộc tiêu đề riêng, loại sản phẩm, định dạng đầu ra, shop, listing, SKU hay ASIN.
- Có thể gửi thêm `referenceLink` dùng HTTPS và tối đa 10 ảnh tham khảo qua `referenceAssetIds`. Ảnh được tải trước qua `POST /api/design/assets?purpose=IDEA_REFERENCE`. Chỉ người tải ảnh lên được gắn ảnh vào yêu cầu.
- Seller có thể sửa brief hoặc hủy khi đang chờ. Mọi thay đổi cần `revision` hiện tại. Không cho đổi Seller hoặc team qua thao tác sửa.

```json
{
  "taskType": "IDEA",
  "salesChannelCode": "ETSY",
  "brief": "Vẽ cá vược phong cách vintage trên cốc trắng."
}
```

## Designer giao file

1. Mở danh sách `GET /api/design/tasks?taskType=IDEA&ideaScope=TEAM`. Danh sách và số đếm tại `/api/design/tasks/summary` dùng cùng phạm vi truy cập. Theo `allowedActions` để hiện thao tác. Designer có quyền `SUBMIT` có thể gửi file ngay từ `REQUESTED`.
2. UI tải file riêng tư qua `POST /api/design/assets?purpose=IDEA_OUTPUT&taskId=...` hoặc Media multipart cho file lớn. Chỉ file READY đúng định dạng, đúng người gửi và đúng task mới được dùng. Chỉ tải dữ liệu vào kho chưa đóng task.
3. UI gọi `PATCH /api/design/tasks/:taskId/submit` với ít nhất một file. Ví dụ dưới đây dùng ID minh họa. Hệ thống lưu người gửi, kết quả và trạng thái hoàn tất trong cùng lần cập nhật. Không cần thao tác giao việc, bắt đầu hoặc duyệt QC.

```json
{
  "revision": 0,
  "outputs": [
    { "kind": "PNG", "assetId": "64e000000000000000000005" }
  ]
}
```

- Luồng mới là `REQUESTED → APPROVED`. UI hiển thị **Hoàn thành**. `APPROVED` là trạng thái kết thúc dùng chung với hệ thống cũ. `approvedBy` để trống vì không có người duyệt. Lịch sử thông thường gồm `CREATE` và `SUBMIT`.
- Một yêu cầu nhận nhiều file. Hỗ trợ PNG, JPG/JPEG, PSD và gói thiết kế ZIP/RAR theo chính sách Media. Yêu cầu cũ có định dạng cụ thể vẫn cần đủ các loại đã yêu cầu.
- Nếu Seller sửa hoặc hủy trong lúc tải, hoặc Designer khác đã hoàn tất trước, lần ghi cũ không được đè kết quả. Tải lại dữ liệu khi gặp 409. Khi mất quyền, đóng chi tiết và làm mới danh sách.
- Seller nhận thông báo và tải được cả bộ file. File đầu tiên đại diện cho bộ kết quả trong Work Score. Nếu ghi điểm lỗi, giữ nguyên trạng thái hoàn thành và trả `SCORE_CREATION_FAILED`. Đối soát theo đúng task bằng `backfillWorkScores.js --design-task-id=<id>`, kiểm tra dry run trước khi áp dụng.

## Phạm vi truy cập

| Người dùng | Phạm vi |
|---|---|
| Seller có `DESIGN:IDEA_REQUEST` | Tạo và xem yêu cầu của mình, sửa hoặc hủy khi chờ, tải kết quả. |
| Quản lý có `DESIGN:IDEA_TEAM_READ` | Xem yêu cầu và kết quả của team kinh doanh được cấp. Seller khác trong cùng team không mặc nhiên có quyền này. |
| Designer có `DESIGN:WORK` | Thành viên đang hoạt động của team thiết kế thấy yêu cầu chờ chưa giao và việc đã giao cho mình. Sau khi hoàn tất, Designer khác mất quyền truy cập qua hàng đợi chung. |
| Quản lý thiết kế | Giữ phạm vi đọc và quản lý được cấp theo team thiết kế hoặc toàn hệ thống. |

Kiểm tra quyền trước khi đếm, phân trang và tải file. Scope shop đơn thuần không cấp quyền cho Idea độc lập. Không tạo đường dẫn công khai cho file.

## Tương thích

Idea gắn listing trước đây vẫn có thể truy cập qua đường dẫn riêng dùng `ideaScope=LISTING` cho tài khoản đủ quyền. Yêu cầu độc lập dùng chung cho nhiều shop. Phase 1 chưa tự tạo listing, mapping, template hoặc lệnh sản xuất. Giữ tương thích với công việc cũ đã phân công hoặc đang chờ duyệt, không chạy chuyển đổi dữ liệu tự động.

Xem [hướng dẫn triển khai](DESIGN_MODULE_GUIDE.md#rolling-out-the-team-queue) trước khi bật quyền tạo trên database dùng chung.
