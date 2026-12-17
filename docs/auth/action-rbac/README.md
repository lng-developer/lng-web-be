# RBAC theo thao tác và phạm vi dữ liệu

**Đã có [bản thử BE và FE tại local](LOCAL.md), mặc định tắt trên các môi trường khác.** Mục tiêu là cấp được một thao tác cho một người tại đúng nơi họ làm việc. Ví dụ, nhân viên CS có thể sửa địa chỉ ở shop A, chỉ xem đơn ở shop B và không được xuất danh sách của cả hai shop.

| Nhu cầu | Tài liệu |
|---|---|
| Tra API hiện nhận quyền gì và sẽ kiểm tra quyền gì | [Ma trận 655 dòng theo method và path](routes.csv) |
| Quản trị tài khoản, quyền, tiền, báo cáo | [Auth, Finance, Report và Dashboard](core.md) |
| Đơn hàng, sản xuất, giao vận | [Order, Customization, Design, Production, Media, Vendor Submission, Shipment, Fulfillment](operations.md) |
| Danh mục, bán hàng và kết nối | [Catalog, Mapping, Vendor, Integration, Shop, Customer](commerce.md) |
| Nhân sự và công cụ nội bộ | [HR, Organization, Work Score, Chat, Notification, System, Audit](people.md) |

## 1. Đâu là vấn đề cần sửa trước?

Backend `34393df4` có 24 module. `src/modules/auth/scripts/seedRbac.js` khai báo 71 mã và 27 role mẫu. Trên các tuyến chuẩn, metadata middleware nhắc đến `ORDERS:WRITE` 80 lần, `FINANCE:WRITE` 58 lần, `AUTH:WRITE` 35 lần. Số lần nhận một mã tại router không cho biết người dùng thực sự có thể hoàn thành bao nhiêu thao tác.

| Ưu tiên | Quan sát trên mã nguồn | Quy tắc cần đạt |
|---|---|---|
| P0 | [Customer](commerce.md) lọc danh sách theo shop nhưng các luồng chi tiết và timeline dùng ID, ghi chú có thể đổi cả trạng thái | Kiểm tra shop cho mọi đường đọc và ghi. Ghi chú không tự cấp quyền đổi trạng thái. |
| P0 | [Shipment](operations.md) nhận quyền theo shop tại route sửa cấu hình đồng bộ chung. QC có nhánh chấp nhận quyền từ bất kỳ team nào | Chỉ global mới thay lịch chung. QC phải đối chiếu team của task. |
| P0 | [Order](operations.md) kiểm tra CASE_MANAGE ở route, sau đó service kiểm tra WRITE trên đơn | Cùng một hành động phải được phép trên đúng đơn. Không ghép hai shop. |
| P0 | [Auth](core.md) dùng chung quyền ghi cho reset mật khẩu, thay role, cấp token. Token máy hiện mang quyền ghi đơn và tài chính | Tách các thao tác đặc quyền và tách danh tính máy. Chặn mọi cách tự cấp thêm quyền. |
| P1 | [HR](people.md), [Report, Finance](core.md) và nhiều module cho xuất bằng quyền đọc. Một số quyền đọc báo cáo được chấp nhận bên Finance | Quyền xem, xem trường nhạy cảm, xuất và thực thi lệnh tách riêng. Giới hạn cùng phạm vi cho CSV, tìm kiếm, API chi tiết và dữ liệu tổng hợp. |

Mức ưu tiên căn cứ vào hậu quả có thể xảy ra. Đây là kết quả đọc mã và kiểm tra cục bộ, chưa xác định tài khoản thật nào chịu ảnh hưởng.

## 2. Cấp quyền cho một người

Giữ `Permission`, `Role`, `AccessAssignment`, `ScopedRolePermission` của Auth. Role là bộ quyền mẫu để cấp nhanh. Mỗi quyền dùng định dạng [RESOURCE:ACTION](../RBAC_NAMING_CONVENTION.md). Không có quyền mặc định theo tên module, menu hay chức danh. Không suy ra READ từ WRITE hoặc tự cấp EXPORT, APPROVE, PLACE từ quyền sửa.

**Ví dụ trên màn hình quản trị** — chọn người dùng → chọn shop A → áp mẫu CS → tích thêm “Sửa địa chỉ” → xem thay đổi trước khi lưu. Khi chọn shop B, các ô quyền phản ánh riêng shop B. Hiển thị nguồn quyền, ngày hết hạn và các assignment khác vẫn cho phép thao tác sau khi bỏ tích.

| Người và phạm vi | Quyền được cấp trong ví dụ | Hành vi |
|---|---|---|
| Linh, CS tại A | `ORDERS:LIST`, `ORDERS:READ`, `ORDERS:READ_PII`, `ORDERS:UPDATE_CS_NOTE` và thêm `ORDERS:UPDATE_ADDRESS` | Xem địa chỉ, sửa địa chỉ theo luồng chuẩn và ghi chú. Không bỏ qua xác thực địa chỉ, sửa số lượng, hủy hay xuất. |
| Linh, chỉ xem tại B | `ORDERS:LIST`, `ORDERS:READ` | Xem đơn đã che dữ liệu cá nhân. Thiếu UPDATE_ADDRESS tại B thì từ chối sửa ngay cả khi gọi trực tiếp API. |
| Huy, tracking tại A | `SHIPMENTS:LIST`, `SHIPMENTS:READ`, `SHIPMENTS:UPDATE_TRACKING` | Sửa mã vận đơn. Không chạy đồng bộ toàn hệ thống hoặc đặt hàng với vendor. |
| Mai, nhập Ads tại A | `FINANCE_IMPORTS:IMPORT_ADS`, `FINANCE_IMPORTS:LIST` | Nhập Ads, xem metadata lô trong phạm vi cho phép. Không xem dữ liệu thô, nhập giao dịch, phân bổ hoàn tiền hoặc tải báo cáo. |

Các bộ trên là ví dụ để duyệt nghiệp vụ. Không tự động áp cho role đang dùng. Với người được cấp hoàn toàn riêng, tạo assignment trên role mẫu rỗng hoặc dùng chế độ thay thế tại assignment đó. Không tạo một role riêng theo tên từng người hay từng shop.

### Cách tính quyền hiệu lực

Giữ quy tắc trong `src/modules/auth/repositories/account.repository.js:35–60,255–385` và `src/modules/auth/models/accessAssignment.model.js:7–99`.

1. Lấy các assignment active của tài khoản đang hoạt động, thỏa thời hạn `validFrom <= now < validUntil` khi có mốc. Kiểm tra scope đích còn hiệu lực.
2. Với mỗi assignment, lấy bộ quyền của rule khớp chính xác `roleId + scopeType + scopeId` nếu có, nếu thiếu thì dùng quyền role. Rule rỗng có nghĩa là rỗng. Global và own hiện không có rule theo ID.
3. Khi `overridePermissions` là mảng, dùng chính mảng đó, kể cả `[]`. Nếu không có hoặc null, dùng hợp của bộ kế thừa và `customPermissions`. UI và API dùng `overridePermissionIds` và `customPermissionIds`. Khi thay riêng quyền ở một shop, sửa đúng `/api/auth/access-assignments/:assignmentId`.
4. Hợp các grant hợp lệ **cho cùng hành động trên đối tượng đang xét**. Override rỗng không thu hồi quyền từ assignment khác hoặc global. Cảnh báo rõ nếu người quản trị muốn thu hồi mà còn nguồn cấp khác. Không thêm cơ chế phủ định ngầm.

| Phạm vi hiện có | Điều kiện áp dụng |
|---|---|
| `global` | Chỉ từ assignment global. Cấu hình hệ thống cần quyền global cụ thể. Hạn chế nghiệp vụ như không tự duyệt vẫn áp dụng. |
| `shop`, `vendor` | Đối chiếu ID chuẩn từ dữ liệu. Quyền vendor không tự mở đơn của mọi shop có dùng vendor đó. |
| `department`, `team` | Kiểm tra quan hệ nhân sự hoặc nhóm phụ trách tài nguyên theo module. Chuyển nhóm kiểm tra cả nguồn và đích. Không suy ra quyền shop từ membership. |
| `own` | Đối chiếu chủ tài nguyên với actor, theo quan hệ do module xác định. Không dùng scopeId null làm ký tự đại diện. |

Duy trì các giới hạn của seller theo account hoặc SKU, nhân viên được giao, thành viên hội thoại và trạng thái workflow. `src/modules/auth/services/sellerAccess.service.js:1–7` hiện dựa vào tập role gộp. Khi chuyển, biểu diễn giới hạn này tại đúng assignment và quan hệ sở hữu. Vai trò trưởng nhóm ở B không được bỏ giới hạn seller ở A. `ADMIN` không tự nhận quyền mới. Cô lập ngoại lệ `SUPER_ADMIN` global hiện có thành truy cập khẩn cấp có lý do, ghi audit, không thay thế xác thực máy hoặc điều kiện bất biến của nghiệp vụ.

## 3. Thực thi thống nhất

`src/modules/auth/middlewares/authorization.js:14–25,88–197` có các cách kiểm tra khác nhau. ANY gộp quyền đang hoạt động. ALL dùng danh sách global. ANY_GLOBAL còn nhận scope khác team. SCOPED đối chiếu scope cụ thể. Không đổi nghĩa các hàm cũ đồng loạt khi còn route phụ thuộc.

- **Auth** cung cấp qua `auth/public.js` hai phép kiểm tra đề xuất. `allowedScopes(actor, action)` trả các grant của đúng mã. `can(actor, action, target)` kiểm tra trên scope đã xác minh. Trả kết quả tường minh cho toàn cục, danh sách giới hạn hoặc từ chối. Không dùng danh sách rỗng để biểu thị toàn cục. Từ chối mã lạ, loại actor sai hoặc thiếu thông tin bắt buộc.
- **Route** xác thực, kiểm tra sơ bộ đúng mã, validate tham số và nhánh thao tác. **Service** của module sở hữu resolve đối tượng qua repository hoặc public port, kiểm tra mọi tác động trước khi ghi. Với request thay nhiều trường, tất cả quyền cần thiết phải hợp lệ trên cùng đối tượng. Không nhận cờ system hay scope do client tự khai làm bằng chứng. Chưa xác thực trả 401, thiếu quyền trả 403, đối tượng ngoài vùng nhìn thấy trả 404 nhất quán.
- **Repository** kết hợp điều kiện nghiệp vụ với từng grant của đúng action trước phân trang, đếm, tổng hợp và tra ID. Nếu nhiều quyền bắt buộc, lấy giao các tập đối tượng được phép. Update phải ràng buộc scope và trạng thái tại lúc ghi. Lô ghi có đối tượng ngoài quyền phải bị chặn trước tác động đầu tiên. Dùng transaction khi nhiều ghi nội bộ phải thành công cùng nhau.
- **DTO** chỉ trả trường được phép. Ví dụ bổ sung `CUSTOMERS:READ_PII` cho email, điện thoại và địa chỉ khách. Che cả preview, log, tìm kiếm, timeline, CSV và file tải xuống. Người chỉ có quyền ghi nhận kết quả tối thiểu. Link ký sẵn giới hạn file, mục đích và thời hạn.
- **Job, socket, public port** giữ actor, action, ID đích và người yêu cầu. Kiểm tra lại trước khi thực thi, gửi dữ liệu hoặc phát lệnh ra ngoài. Luồng tự động dùng danh tính dịch vụ và quyền giới hạn riêng. Không chuyển yêu cầu người dùng sang system để vượt kiểm tra. Ghi audit thao tác đặc quyền, thay đổi grant và từ chối nhạy cảm, gồm actor, mã, scope, target, kết quả, request ID, không ghi token hay payload riêng tư.
- **Frontend** chỉ dùng tổng quyền để quyết định hiện menu. `lng-web-fe` tại `81b5b0aa`, `src/shared/auth/permissions.ts:13–55` có cả kiểm tra gộp và theo scope. Khi quyền global chưa tải xong, chờ dữ liệu. Dùng `/auth/me` cho quyền nền, trả `allowedActions` theo bản ghi cho nút phụ thuộc chủ sở hữu hoặc trạng thái. Làm mới sau đổi quyền, đổi shop hoặc 403. Backend luôn kiểm lại. Không bắt buộc cấp quyền mở một module khác chỉ để lấy tùy chọn cho form.

Tham chiếu [OWASP về kiểm soát truy cập](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) và [quyền trên từng thuộc tính API](https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/).

## 4. Đọc bảng và giới hạn kiểm kê

[CSV](routes.csv) có **655 cặp method và path** gồm 652 tuyến chuẩn và 3 alias vendor webhook. Bảng dùng **507 mã cơ sở đề xuất** sau khi loại trùng, trong đó 20 mã trùng tên với seed. Các quyền bổ sung theo trường, loại payload, kênh socket và thao tác gián tiếp nằm trong tài liệu từng nhóm. Đây là danh sách ứng viên để rà soát theo nghiệp vụ. Chỉ phát hành các mã đã có kiểm tra thực tế. Giao diện quản trị nên nhóm theo tài nguyên, hiển thị mẫu vai trò và cho tìm theo thao tác, tránh yêu cầu chọn hàng trăm ô.

- `current_authenticate_detected` và `current_mode` phản ánh middleware mà công cụ nhận diện. `UNANNOTATED` chỉ nghĩa là không có metadata chuẩn được phát hiện. Ví dụ `/api/system/dashboard` dùng middleware riêng. Cột hiện tại không mô tả hết service.
- `proposed_base_policy` là điều kiện đầu vào. Dấu `+` cần đủ các quyền, ưu tiên trước `|` biểu thị các nhánh. Phải chọn nhánh khớp payload, loại actor và trường thực sự trả về. Không dùng điều kiện OR làm quyết định cuối cho cả API. `details` trỏ đến quy tắc bổ sung. Với xuất file, luôn cần quyền xuất và quyền xem tập dữ liệu tương ứng trên cùng phạm vi.
- `@SESSION` giữ quy trình xác thực riêng, `@SELF` chỉ phiên người dùng hiện tại, `@HEALTH` chỉ trạng thái tối thiểu. `@EXTENSION`, `@DEVICE`, `@WEBHOOK`, `@OAUTH_CALLBACK`, `@SIGNED_URL` cần xác minh riêng đúng mục đích. Không cấp các ký hiệu này cho role.
- Tái kiểm kê bằng `tools/api-contract/routeInventory.js:7–60` trên router Express. Lần chạy gốc có 599 dòng. Bổ sung mount path trong bộ nhớ cho 4 router integration tại `src/modules/integration/routes/index.js:12–16` gồm extension-commands, amazon-tracking-submissions, listing-image-sync và teams, thêm 53 dòng. Đối chiếu `src/modules/index.js:57–86` cho ba alias. Gồm 39 cặp GET và POST `/_search` từ `src/shared/utils/batchSearch.js:20–24`. Không tính `/health` và `/internal/metrics` cấp ứng dụng ngoài 24 module. Giới hạn metrics ở mạng giám sát khi bật.
- Đã đọc trực tiếp các luồng liên quan do metadata chỉ mục thay đổi và thư mục vendor bị loại khỏi chỉ mục. Chưa kiểm chứng mọi nhánh service, reverse proxy, quyền thực tế trong DB hoặc client đang triển khai. Không dùng CSV để tự động seed.

## 5. Chuyển đổi và tiêu chí dừng

1. **Lập đường cơ sở.** Chốt danh mục mã và loại scope hợp lệ theo hành động với người phụ trách. So sánh hiệu lực trước và sau theo tài khoản, role, scoped rule, custom, override, thời hạn và loại token. Xuất chênh lệch gồm quyền tăng, mất, đổi scope và nguồn cấp. Không tự bung WRITE thành mọi quyền con. Quyền xuất, dữ liệu nhạy cảm, đặt hàng, cấp quyền và trả lương cần xác nhận riêng. Giữ bằng chứng phiên bản trước chuyển đổi.
2. **Tách bộ quyền đang chạy khỏi bộ mới.** Dùng phiên bản chính sách và bộ gán thử riêng khi so sánh, kể cả 20 mã trùng tên. Chỉ thêm mã thiếu bằng thao tác chạy lại an toàn. Không chạy lại seed mặc định vì `seedRbac.js:313–356` ghi lại mảng quyền role, và ADMIN đang tham chiếu toàn bộ danh mục. Thay ADMIN bằng danh sách đã duyệt trước khi thêm mã. Không thay đổi quyền thật trong bước so sánh.
3. **Sửa P0 và chạy song song để đo.** Bổ sung kiểm thử cho các điểm P0, xử lý giới hạn đối tượng ngay tại service. Thử một nhóm CS tại một shop, tính cả hai quyết định nhưng chỉ chính sách đã chọn có hiệu lực. Ghi chênh lệch không chứa PII. Không dùng phép OR giữa chính sách cũ và mới. Triển khai theo hành động cùng mọi đường gọi, gồm UI, GET, POST tìm kiếm, batch, worker, export và alias.
4. **Thu hồi đúng lúc.** Cache hiện có TTL 300 giây (`src/modules/auth/repositories/account.repository.js:20,434–449,831–849`). Mảng scope kết xuất ở dòng 312–335 không mang mốc hiệu lực. Giới hạn TTL tới mốc thay đổi grant gần nhất, gồm thời điểm bắt đầu và hết hạn của cả global. Đổi phiên bản cache sau thay đổi role, rule, account, assignment hoặc membership. Khi không xác nhận được phiên bản, nạp lại từ nguồn chuẩn hoặc từ chối. Kiểm tra với token cũ và job đã xếp hàng.
5. **Mở rộng theo nhóm.** Sau CS, xử lý export và tài chính, nhân sự, sản xuất, vendor và tích hợp. Chỉ mở khi mọi quyền tăng đã được duyệt, tác vụ hợp lệ còn chạy, mọi ca âm bị chặn và đối chiếu không còn sai lệch chưa giải thích. Kiểm tra đủ đường truy cập theo các bảng chi tiết. Nếu lỗi, tắt hành động bị ảnh hưởng hoặc quay lại phiên bản quyền đã xác minh, giữ các ràng buộc P0 và thu hồi mới, vô hiệu cache. Gỡ mã cũ sau khi không còn client, job, assignment hoặc rule tham chiếu.

**Điều kiện nghiệm thu tối thiểu cho từng hành động** — kiểm thử cho phép đúng một grant, từ chối thiếu mã, sai shop hoặc team, hết hạn, bị thu hồi, override rỗng, ghép quyền chéo scope, ID ngoài phạm vi và payload có thêm trường bị cấm. So khớp dữ liệu giữa list, detail, search, tổng và export. Kiểm tra không có ghi, job hay gọi vendor khi bị từ chối. Chạy các test với middleware thật, vì `tests/api/routePermissionMatrix.supertest.test.js:25–58` mock cách gộp quyền. CI cần phát hiện route mới thiếu chính sách, kiểm tra thêm quy tắc theo nhánh và quyền bị seed nhưng không được dùng.
