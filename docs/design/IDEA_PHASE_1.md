# Idea Task · Phase 1 · Seller và Team

Quyết định ngày 22/12/2026. Idea thuộc Seller và team sở hữu, có thể tái sử dụng cho nhiều shop. Mỗi Idea là một DesignTask và một mẫu thiết kế. Có thể hoàn tất từ brief đến QC và ghi điểm trước khi có shop, listing, SKU hoặc ASIN. Không nhân bản task hoặc tính điểm theo số shop.

## Phạm vi và các mặc định đề xuất

- Seller là người tạo. BE lấy `requestedByAccountId` từ phiên đăng nhập. `ownerTeamId` là team kinh doanh chịu trách nhiệm lúc tạo. `designTeamId` là team nhận việc. Hai team có thể khác nhau. Không dùng team của Designer để thay đổi quyền sở hữu.
- Mỗi team chỉ có một lựa chọn hợp lệ thì tự chọn. Nếu có nhiều lựa chọn, yêu cầu chọn rõ. Nếu không có thì báo thiếu cấu hình và chặn tạo. Kiểm tra lại membership, quyền và trạng thái active ở BE. Không tự chọn team đầu tiên.
- Lưu cả hai team tại thời điểm tạo. Khi nhân sự đổi team, task không tự chuyển. Seller còn quyền request xem được Idea do mình tạo. Quyền quản lý team kiểm tra theo scope hiện hành. Không cho đổi chủ qua sửa brief.
- Không bắt buộc hay lưu shop dự kiến ở Phase 1. Queue Idea mới dùng chung cho Amazon và Etsy. Chưa tạo thư viện, liên kết shop/listing, chuyển Internal Template, tạo mapping, production, vendor hoặc báo cáo doanh thu. Những việc đó thuộc Phase 2–3.
- Giữ nguyên Idea cũ gắn listing và quyền theo shop của chúng. Đọc được qua luồng cũ khi có quyền. Không gán chủ suy đoán, không tự chuyển đổi. Giữ nguyên PSD, Clone, Mockup, PNG và Scale.
- Mặc định bên dưới là đề xuất để duyệt trước khi triển khai. Dùng plan ngày 16/09 về chuyển Template làm tài liệu tham khảo cho Phase 2.

## Quyền và quy trình

| Người dùng | Phạm vi và thao tác |
|---|---|
| Seller có `DESIGN:IDEA_REQUEST` | Tạo, xem Idea của mình, sửa hoặc hủy khi REQUESTED, xem lý do trả lại, tải kết quả đã duyệt. |
| Trưởng nhóm kinh doanh có `DESIGN:IDEA_TEAM_READ` | Xem Idea thuộc ownerTeamId được cấp, tải kết quả đã duyệt. Thành viên cùng team không mặc nhiên xem được mọi Idea. |
| Design Lead có `DESIGN:WRITE` | Theo designTeamId hoặc quyền global. Phân công, đổi Designer trước khi bắt đầu, hủy task chưa duyệt kèm lý do, QC. |
| Designer có `DESIGN:WORK` | Chỉ task giao mình trong phạm vi được cấp. Bắt đầu, xem brief và file tham khảo, nộp bài, sửa và nộp lại. |
| QC có `DESIGN:REVIEW` | Xem các phiên bản, duyệt hoặc trả lại trong designTeamId được cấp hoặc global. |
| `DESIGN:READ` | Chỉ đọc theo designTeamId hoặc global. Scope shop đơn thuần không mở quyền cho Idea độc lập. |

Dùng Auth RBAC, không kiểm tra tên role ở FE. Người có nhiều quyền nhận hợp các thao tác hợp lệ. Không duyệt bài chính mình nộp. Seller gửi yêu cầu qua quyền riêng, không được cấp DESIGN:WRITE chỉ để tạo. Mọi kiểm tra áp dụng với API trực tiếp, file, detail, lịch sử, summary và export. Không cấp quyền chỉnh điểm cho Seller.

| Trạng thái | Hành động tiếp theo |
|---|---|
| REQUESTED | Sửa brief, giao việc hoặc hủy |
| ASSIGNED | Đổi Designer, bắt đầu hoặc hủy |
| IN_PROGRESS | Nộp phiên bản mới hoặc hủy |
| SUBMITTED | Duyệt phiên bản hiện tại, yêu cầu sửa có lý do hoặc hủy |
| REJECTED | Giữ người phụ trách, nộp lại thành phiên bản tiếp theo hoặc hủy |
| APPROVED / CANCELLED | Chỉ đọc. Không xóa cứng, mở lại hay thay file đã duyệt trong Phase 1. |

Mỗi lần chuyển trạng thái có người thực hiện, thời gian và lịch sử. Thông báo cho Designer khi giao, trả lại hoặc hủy và cho Seller khi duyệt hoặc hủy. Giữ các phiên bản cũ, lý do sửa và người QC. Thao tác trên dữ liệu cũ trả 409 và yêu cầu tải lại.

## Hợp đồng dùng chung

Các đường dẫn dưới đây tương đối với `/api/design`. Đây là hợp đồng đề xuất. Dùng envelope `{success, data}`, lỗi, ID chuỗi, phân trang và thời gian ISO UTC như hệ thống hiện tại.

- `GET /tasks/idea-options` trả `{ownerTeams, designTeams, canCreate}`, mỗi lựa chọn gồm `{id,name}`. Chỉ trả team hợp lệ. Product Type dùng `GET /api/catalog/product-type-groups` và chỉ nhận nhóm active.
- `POST /tasks` nhận ví dụ bên dưới. Phân biệt Idea mới bằng `taskType=IDEA` cùng `ownerTeamId` và không có listing. Giữ hợp đồng tạo cũ có listing. Từ chối payload trộn hai kiểu, giả mạo Seller hoặc shop. Không để Joi âm thầm bỏ trường sai. Trả 201 và DTO chi tiết.
- `PATCH /tasks/:taskId` nhận `revision` và các trường nội dung thay đổi. Không cho sửa loại, Seller hoặc team. `null` xóa link hoặc deadline, `[]` xóa ảnh. Trả 200 và DTO mới.
- `GET /tasks` và `GET /tasks/summary` dùng `taskType=IDEA&ideaScope=TEAM` cho Idea độc lập. Cùng điều kiện search, ownerTeamId, requestedByAccountId, designTeamId, assignedDesignerId, priority, dateFrom, dateTo. Chỉ list nhận thêm status, page, limit. Search theo ID, title, brief. Lọc quyền trước đếm và phân trang. Chế độ cũ không có ideaScope giữ dữ liệu theo listing, không trộn vào queue mới. Không chuyển truy vấn IDEA thành PSD. Queue mới bỏ lọc theo kênh và tìm theo ASIN/SKU.
- `GET /tasks/:taskId`, `GET /tasks/:taskId/submissions` và `GET /assignees?taskType=IDEA&designTeamId=...` dùng phạm vi tương ứng. Assignee phải là Designer active đủ quyền trong team nhận việc.
- `POST /assets?purpose=IDEA_REFERENCE` nhận ảnh tham khảo của Seller. File kết quả dùng upload hiện có với purpose riêng `IDEA_OUTPUT` và taskId, kể cả multipart. Khóa file theo người upload và task, kiểm tra READY, định dạng, giới hạn dung lượng và quyền khi gắn, xem trước hoặc tải. Không cho truy cập qua URL công khai.
- `PATCH /tasks/:taskId/{assign,start,submit,approve,reject,cancel}` dùng revision hiện tại cho Idea độc lập. Assign nhận assignedDesignerId. Submit nhận `outputs: [{kind,assetId}]` và note tùy chọn. Mỗi loại yêu cầu phải có ít nhất một file, không lặp assetId. Approve nhận submissionId và approvedAssetId đại diện thuộc phiên bản mới nhất, duyệt cả bộ file. Reject nhận submissionId và rejectReason. Cancel nhận cancelReason. Start chỉ cần revision. Giữ endpoint và body cũ cho các loại task khác.

```json
{
  "taskType": "IDEA",
  "ownerTeamId": "660000000000000000510001",
  "designTeamId": "660000000000000000510002",
  "productTypeGroupId": "660000000000000000510003",
  "title": "Fishing Dad",
  "brief": "Phong cách vintage, cá vược và chữ màu kem.",
  "referenceLink": "https://example.com/reference",
  "referenceAssetIds": [],
  "requestedOutputs": ["PSD", "PNG", "MOCKUP"],
  "priority": "NORMAL",
  "dueAt": "2026-12-28T10:00:00.000Z"
}
```

Title 1–160 ký tự, brief 1–2000 sau trim. Một link HTTPS tùy chọn, tối đa 10 ảnh PNG/JPEG. Product Type bắt buộc. Chọn ít nhất một loại đầu ra. PSD nhận PSD/ZIP/RAR, PNG nhận PNG, Mockup nhận PNG/JPEG. Priority theo enum hiện tại, mặc định NORMAL. Deadline tùy chọn, hiển thị theo múi giờ đang chọn. `requestedOutputs` riêng cho Idea để không kích hoạt quy tắc PSD của Listing.

DTO dùng các trường DesignTask hiện có gồm id, taskType, status, priority, brief, requestedByAccountId, requestedBy, assignedDesignerId, assignedDesigner, latestSubmission và timestamps. Bổ sung `ideaScope: "TEAM"`, `revision`, `title`, `ownerTeamId`, `ownerTeamName`, `designTeamId`, `designTeamName`, `productTypeGroupId`, `productTypeName`, `referenceLink`, `requestedOutputs`, `dueAt`, `allowedActions`. Các ID shop/listing là null khi có trong DTO. Detail có referenceAssets, history, submissions với outputs gồm kind, assetId và metadata file được phép đọc. Chỉ trả dữ liệu theo quyền, không suy diễn Seller từ SKU. Các action gồm EDIT, CANCEL, ASSIGN, START, SUBMIT, APPROVE, REJECT, DOWNLOAD_APPROVED. FE đọc danh sách này, BE vẫn kiểm tra lại.

## Điểm và nghiệm thu

Chỉ tính điểm cho người nộp phiên bản được duyệt, một lần cho cả bộ file. Dùng Work Score theo cấu hình IDEA và priority hiện hành, mặc định cơ sở 2. Giữ team nhân sự của Designer riêng với team sở hữu Idea. Không dùng shop giả. Nếu ghi điểm lỗi sau khi duyệt, trả cảnh báo SCORE_CREATION_FAILED và cho phép đối soát bằng đúng khóa nguồn, không duyệt lại.

Kịch bản bắt buộc trên môi trường thử nghiệm cô lập

1. Seller A tạo hai Idea đang mở cùng team, không shop/listing. Seller B không thấy qua danh sách, số đếm, ID, tìm kiếm hay link file. Lead đúng team thấy cả hai. Sales không nhận PSD trong queue Idea.
2. Lead phân công, Designer nộp V1, QC trả lại có lý do, Designer nộp V2 gồm nhiều file. Từ chối duyệt V1. Hai lần duyệt đồng thời chỉ một lần thành công, một điểm công việc được ghi cho V2. Seller tải được cả bộ V2.
3. Mô phỏng lỗi ghi điểm, chạy đối soát hai lần cho đúng nguồn. Có đúng một bản ghi active. Kiểm tra danh sách, chi tiết, tổng điểm và phạm vi các team.
4. Hủy task giữ lịch sử. Đổi team hoặc thu hồi quyền không làm lộ file. Idea cũ và quy trình PSD vẫn dùng đúng Listing. Không phát sinh bất kỳ Listing, Template, Production, Mapping hay Vendor Submission mới nào.
