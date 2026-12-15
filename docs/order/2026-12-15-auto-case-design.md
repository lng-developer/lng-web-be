# Auto Case · Đặc tả nghiệp vụ và hợp đồng BE–FE

**Ngày** 15/12/2026 · **Trạng thái** Đề xuất để review, chưa bật quy tắc mới.
**Mốc đối chiếu** `lng-web-be@ec0e544b` và `lng-web-fe@bfe5976c` trên `origin/develop`. Đối chiếu lại khi bắt đầu code.
**Kế hoạch** [Backend](../superpowers/plans/2026-12-15-auto-case-be.md) · FE tại `lng-web-fe/docs/superpowers/plans/2026-12-15-auto-case-fe.md`.

## 1. Mục tiêu và lựa chọn

CS cần biết đơn mắc ở đâu, ai cần làm gì và khi nào Case biến mất khỏi hàng chờ. Production phải tiếp tục với cảnh báo. Mỗi thao tác sửa lỗi chỉ được vượt qua đúng nguyên nhân đang sửa. Một webhook đến muộn không được đóng nhầm Case của lần gửi mới.

| Phương án | Điểm mạnh | Rủi ro |
|---|---|---|
| Chỉ chạy cron | Dễ backfill | Chậm gỡ chặn, có thể quét DB quá nhiều, bỏ lỡ tín hiệu ngắn |
| Chỉ xử lý sự kiện | Phản hồi nhanh | Quá hạn tự phát sinh theo thời gian, callback có thể đến thiếu |
| Sự kiện và đối soát định kỳ, đề xuất chọn | Sửa ngay khi có bằng chứng, khôi phục khi mất sự kiện | Cần quy tắc dùng chung, chống trùng, theo dõi độ trễ |

Dùng OrderCase hiện có. Giữ endpoint, quyền theo shop, cấu trúc module và ba trạng thái `OPEN / RESOLVED / CANCELLED`. Không tự retry tạo đơn vendor, thu tiền, mua nhãn, gửi Amazon hoặc thay đổi lịch đồng bộ. Case chỉ phản ánh dữ liệu mà các luồng đó đã xác nhận. Không biến mọi trạng thái chờ của Scale/QC/mapping thành lỗi.

**Hiện trạng cần sửa** — `ensureOpenOrderCase` tìm theo order + loại, `resolveOpenOrderCaseByType` cũng vậy. Production, Order Workflow và các đường gửi/retry vendor đang dùng `caseStatus`. FE chỉ lấy phần tử OPEN đầu tiên. Scanner hiện cảnh báo trước hạn 48/24 giờ và quá Ship By. Mốc chờ tracking **sau khi submit 48 giờ** là quy tắc khác.

## 2. Ma trận quyết định

Mỗi dòng tạo một nguyên nhân riêng. Cột “gỡ” mô tả bằng chứng đủ để tự resolve trừ dòng ghi “thủ công”. Chỉ Case SYSTEM được tự xử lý. Cột “chặn” áp dụng cho production/gửi vendor của phạm vi liên quan, không chặn đồng bộ trạng thái, tra cứu hay thao tác khắc phục đúng lỗi.

| ID / reasonCode | Loại · phạm vi | Mở khi | Gỡ khi | Chặn |
|---|---|---|---|---|
| R01 `ADDRESS_INVALID` | ADDRESS · order | Địa chỉ hiện tại INVALID | VALID hoặc OVERRIDDEN đúng phiên bản địa chỉ | Có |
| R02 `ADDRESS_WARNING` | ADDRESS · order | WARNING cần người xác nhận | Như R01 | Có |
| R03 `ADDRESS_API_FAILED` | ADDRESS · order | Địa chỉ đủ điều kiện kiểm tra, hết retry vẫn lỗi | Lần kiểm tra thành công thay bằng kết quả R01/R02 hoặc gỡ nếu hợp lệ | Có |
| R04 `VENDOR_SUBMIT_FAILED` | VENDOR_SUBMISSION · submission | Gửi thất bại xác định, ngoài R05 | Xác nhận đã SUBMITTED cho lần gửi tương ứng | Có |
| R05 `VENDOR_OUT_OF_STOCK` | VENDOR_SUBMISSION · submission | Vendor xác nhận hết hàng | Lần gửi hợp lệ sau khi có hàng/remap thành công, liên kết bản cũ | Có |
| R06 `VENDOR_SELECTION_CHANGED` | VENDOR_SUBMISSION · submission | Lựa chọn vendor thay đổi trước dispatch | Đã rebuild đúng mapping và có xác nhận gửi | Có |
| R07 `VENDOR_NEEDS_REVIEW` | VENDOR_SUBMISSION · submission | Trạng thái NEEDS_REVIEW, chưa rõ vendor đã nhận | Đối soát xác nhận nhận đơn, hoặc thay bằng lỗi xác định | Có |
| R08 `VENDOR_ON_HOLD` | VENDOR_SUBMISSION · submission | Đơn đã nhận, vendor báo hold | Vendor xác nhận tiếp tục sản xuất hoặc giao hàng và hết hold | Không |
| R09 `VENDOR_PRODUCTION_FAILED` | VENDOR_SUBMISSION · submission | Vendor xác nhận sản xuất thất bại sau submit | Cùng đơn vendor có bằng chứng sản xuất lại thành công hoặc đã giao | Không |
| R10 `TRACKING_DELAYED` | SHIPMENT · kiện | Từ submittedAt đủ 48 giờ vẫn thiếu tracking hợp lệ | Đúng kiện có tracking hợp lệ | Không |
| R11 `SHIP_BY_OVERDUE` | SHIPMENT · kiện | Đã đến shipByDate, còn nghĩa vụ giao và thiếu tracking | Có tracking hợp lệ hoặc hạn được sửa hợp lệ về tương lai | Không |
| R12 `TRACKING_INCOMPLETE` | SHIPMENT · kiện | Có mã nhưng thiếu/sai trường bắt buộc sau chuẩn hóa, fallback, hoặc có xung đột | Mã và trường cần thiết đã hợp lệ cho kênh tương ứng | Không |
| R13 `AMAZON_UPLOAD_FAILED` | SHIPMENT · kiện Amazon | Kết quả Amazon xác định dòng lỗi, hoặc lỗi gửi cuối cùng có thể quy đúng kiện | Có bằng chứng Amazon chấp nhận đúng dòng của lần gửi tương ứng hoặc lần gửi lại mới hơn | Không |
| R14 `SHIPMENT_EXCEPTION` | SHIPMENT · kiện | Carrier báo exception đã chuẩn hóa | Có sự kiện mới hơn xác nhận vận chuyển bình thường hoặc delivered | Không |
| R15 `REFUND` | REFUND · order hoặc item | Import/đối soát tài chính hoặc Etsy phát sinh hoàn tiền theo luồng hiện tại | Nhân sự đối soát thủ công | Không |
| R16 `MARKETPLACE_CANCELLED` | OTHER · order | Hủy một phần, yêu cầu hủy hoặc hủy sau khi bắt đầu fulfillment cần người kiểm tra | Nhân sự xử lý thủ công | Có |

**Ưu tiên và ngưỡng đề xuất**

- R01–03 chỉ giữ một nguyên nhân đang hiệu lực cho địa chỉ hiện tại. Đổi trạng thái lỗi trong cùng transaction, không mở khóa giữa chừng. Bỏ qua quốc gia không hỗ trợ. Sửa địa chỉ chưa đồng nghĩa đã xác thực.
- R05 thay R04 nếu nguyên nhân là hết hàng. R07 không được tự gửi lại. Khi cùng phản hồi có ON_HOLD và production failed ưu tiên R09, lưu hold như dữ kiện phụ. Ví dụ MangoTee hết công suất không phải hết hàng. Không tự gỡ lỗi production chỉ vì tạo nhãn.
- R10 và R11 có thể đồng thời mở, gộp hiển thị/thông báo theo kiện. Nếu mã sai định dạng chỉ mở R12 cho mã đó và giữ các cảnh báo trễ đang có đến khi đủ bằng chứng. Cả hai ngưỡng dùng timestamp UTC, so sánh `now >= deadline`. Không có submittedAt thì không suy từ createdAt. Ship By dùng đúng hạn chuẩn đã lưu, ngày xuất Amazon theo Pacific là quy tắc riêng.
- Chỉ tính item thực sự cần giao. Với R11 chưa có submission dùng item, gắn sang submission rồi shipment khi xác định được quan hệ. R10 khởi đầu ở submission nếu chưa có kiện. Khi tách kiện, đánh giá từng kiện còn thiếu trước khi kết thúc bản tổng. Khi không xác định được quan hệ, giữ nguyên và báo cần đối soát. Không dùng tracking của kiện A để gỡ lỗi kiện B.
- Lỗi transport, timeout, trạng thái không rõ hay UNREPORTED là thiếu bằng chứng. Không dùng trạng thái batch SUCCEEDED thủ công, preview hay cờ CONFIRMED nội bộ đơn lẻ để gỡ R13. Không tạo R13 cho mọi dòng cùng batch chỉ vì một dòng lỗi.
- Đơn bị hủy toàn bộ tại LNG ngừng tạo R01–14. Hủy Case SYSTEM vận hành hết hiệu lực bằng CANCELLED và ghi nguyên nhân, giữ R15/R16 và các Case khác cần review. Hủy một item chỉ ảnh hưởng phần liên quan. SHIPPED giữ cơ chế polling hiện có. Không mở Case trễ cho kiện đã giao, đã hoàn về hoặc đã hủy. Đơn replacement kế thừa theo quy tắc cũ cho Case người dùng, đánh giá mới các Case SYSTEM theo dữ liệu đơn đích, không sao chép ID kiện gốc.

## 3. Dữ liệu và tính nhất quán

- `source = SYSTEM | MANUAL | LEGACY` bất biến. Các endpoint user tạo MANUAL. Chỉ service nội bộ có quyền tạo SYSTEM. Bản ghi cũ thiếu nguồn được đọc là LEGACY, giữ hiệu lực chặn cũ cho đến khi có quyết định phân loại. Không suy nguồn từ createdBy rỗng, title hoặc template. Case tự tạo cũ chưa phân loại đưa vào danh sách review, tránh tự mở trùng vì thiếu mã.
- `reasonCode` theo bảng, để null cho MANUAL/LEGACY. `blocking` độc lập severity. Đề xuất mặc định MANUAL chặn như cũ, cho người có quyền quản lý chọn cảnh báo nếu nghiệp vụ cho phép. Không được bỏ qua chặn cứng về hủy đơn, địa chỉ, quyền hay tài chính.
- `scopeType = ORDER | ITEM | SUBMISSION | SHIPMENT`, `scopeId` và các liên kết orderId, orderItemId, vendorSubmissionId, shipmentId, vendorId. Xác thực tất cả liên kết cùng shop/order. `deduplicationKey` do BE tạo từ shop, order, reason, scopeType, scopeId. Unique partial index chỉ áp dụng SYSTEM + OPEN + key hợp lệ. Hai sự kiện trùng chỉ có một lần mở, một timeline và một notification. Tái phát thực sự sau resolve tạo bản ghi mới.
- `firstDetectedAt`, `lastDetectedAt`, `resolvedSource`, ghi chú và thời điểm kết thúc, actor, mã lỗi an toàn, `evidenceAt` và mã sự kiện/phiên bản nguồn nếu có. Không lưu credential, PII, raw payload hay URL chứa chữ ký. So phiên bản với trạng thái mới nhất kể cả khi Case cũ đã đóng. Không dùng thời gian nhận webhook làm bằng chứng duy nhất. Sự kiện cũ hoặc trùng là no-op. Đóng tay một SYSTEM khi nguyên nhân còn tồn tại cần lưu dấu chặn mở lại cùng sự cố, reset sau bằng chứng hồi phục.
- Sau chuyển trạng thái, đồng bộ Order và Workbench trong transaction hiện có. `caseStatus = OPEN` khi còn bất kỳ Case mở nào, còn lại `NONE`. `openCaseCount` và `blockingCaseCount` là số Case, `hasBlockingCase` là cờ tổng. Chặn ở order ảnh hưởng toàn bộ, chặn ở item/submission/kiện ảnh hưởng đúng item. Phải trả thêm `blockingOrderItemIds` và `hasOrderLevelBlock` để phân biệt. Nếu chưa có dữ liệu mới thì giữ hành vi cũ. Đồng bộ các thay đổi severity/blocking và sửa trạng thái khi tạo/đóng đồng thời. Chỉ recheck tác vụ bị ảnh hưởng sau commit.
- Action sửa lỗi phải có permission hiện tại, trùng ID và đúng lý do. Ví dụ retry submission A được bỏ qua R04 của A sau khi xác định chưa gửi thành công. Vẫn từ chối nếu còn R01 trên order hoặc R07 liên quan. Retry cần giữ thẩm quyền xuyên suốt chuyển FAILED → READY → submit, không cho payload bên ngoài tự đặt bypass. Nếu remap tạo submission mới cần liên kết thay thế được xác minh. Không tự tạo production task khi chỉ thay đổi cảnh báo.

## 4. Hợp đồng API đề xuất

Giữ `GET /api/orders/cases` với `page, limit, orderId, orderItemId, shopId, status, caseType, severity, q`. Thêm `source, reasonCode, blocking, vendorId, minAgeHours, shipByOverdue`. Điều kiện kết hợp AND, tìm kiếm q giữ cách escape, sắp xếp createdAt rồi _id giảm dần. Filter tuổi theo firstDetectedAt, fallback createdAt cho lịch sử. `shipByOverdue` dùng hạn hiện tại và nghĩa vụ còn thiếu tracking. Không tính lại trên riêng trang FE. GET chi tiết trả comments và thông tin item trong phạm vi đọc.

Ví dụ JSON rút gọn của Case và tổng hợp trên Order. ID chỉ là dữ liệu test.

```json
{
  "case": {
    "id": "660000000000000000000001", "orderId": "660000000000000000000002",
    "orderItemId": "660000000000000000000003", "caseType": "SHIPMENT", "status": "OPEN",
    "source": "SYSTEM", "reasonCode": "TRACKING_DELAYED", "blocking": false, "severity": "MEDIUM",
    "scopeType": "SHIPMENT", "scopeId": "660000000000000000000004",
    "shipmentId": "660000000000000000000004", "vendorSubmissionId": "660000000000000000000005",
    "vendorId": "660000000000000000000006", "vendorName": "Example", "sku": "SKU-01",
    "productCode": "MUG-11", "title": "Tracking delayed", "description": null,
    "firstDetectedAt": "2026-12-15T04:00:00Z", "lastDetectedAt": "2026-12-15T05:00:00Z",
    "resolvedSource": null, "resolutionNote": null, "allowedActions": ["RECHECK_TRACKING"]
  },
  "order": {
    "caseStatus": "OPEN", "openCaseCount": 1, "blockingCaseCount": 0,
    "hasBlockingCase": false, "hasOrderLevelBlock": false, "blockingOrderItemIds": []
  }
}
```

- `GET /api/orders/cases/:caseId` và danh sách giữ response envelope. Bổ sung `orderExternalId` và giữ `shopId` trên dòng đã kiểm tra quyền. Các trường mới phải tương thích ngược. `allowedActions` là tập con của `VALIDATE_ADDRESS, REMAP, RETRY_VENDOR, RECHECK_TRACKING, REVIEW_VENDOR, REVIEW_AMAZON, COMMENT, RESOLVE, CANCEL, EDIT`. Không trả hành động gây tác dụng phụ nếu thiếu ID, quyền hoặc không đúng trạng thái. FE mở đúng quy trình hiện có, server kiểm tra lại tại mutation.
- Giữ các đường POST/PATCH và POST `/:caseId/resolve`, `/cancel`, `/comments` dưới `/api/orders/cases`. Xác thực như router hiện tại gồm quyền đọc, ORDERS:CASE_MANAGE, ORDERS:WRITE tương ứng và shop scope. Chặn client ghi nguồn, reason hệ thống, timestamp, key. Chỉ cho cập nhật blocking theo policy MANUAL. 409 khi trạng thái đã đổi, FE tải lại chi tiết, không tự gửi lại.
- Event trong domain gọi qua `order/public.js`. Scanner thời hạn chạy theo nhịp 15 phút hiện có, đối soát mỗi 60 phút, dùng lock và cursor. Không gọi lại vendor chỉ để mở Case. Giữ notification deadline cũ cho đơn sắp đến hạn, coalescing theo order + scope + lần mở để tránh gửi hai lần khi quá hạn.
- FE giữ tab OPEN_CASE trên Orders, hiển thị cả cảnh báo, phân trang Case trong modal, xem được lịch sử. Không thay đổi phân quyền hay quy định xác nhận upload Amazon.

## 5. Trình tự phát hành

1. BE nền tảng và contract tương thích → FE đọc schema cũ/mới → BE nối các rule và đối soát ở chế độ quan sát → kiểm thử end-to-end trên develop.
2. Kiểm tra dữ liệu theo shop, kết quả dry-run và index. Mở dần từng nhóm. Số liệu đối chiếu lúc khảo sát là 14 Case OPEN gồm 7 ADDRESS, 5 REFUND và 2 VENDOR_SUBMISSION. 119 order PROCESSING là ảnh chụp riêng, không cộng các nhóm trùng nhau, không hard-code ID hay số lượng khi backfill.
3. Đề xuất khi có sự cố thì dừng auto-write và backfill, giữ đọc tổng hợp mới. Không quay về logic mọi OPEN đều chặn khi còn cảnh báo mới. Giữ audit, khôi phục có chọn lọc theo runId sau đối chiếu. Không sửa dữ liệu thật trong giai đoạn viết plan.

**Điều kiện duyệt trước khi bật** — xác nhận ngưỡng 48 giờ, chính sách hủy/đóng thủ công SYSTEM, quyền tạo MANUAL cảnh báo, phạm vi item và quan hệ remap. Đặc tả này đề xuất giá trị mặc định để viết test. Chưa có quyết định áp dụng chúng lên production.
