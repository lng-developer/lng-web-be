# Quyền theo thao tác cho thương mại và tích hợp

Đối chiếu mã nguồn tại `34393df4`. Cột hiện tại mô tả điều kiện ở router. Service có thể kiểm tra thêm. Các mã đích là đề xuất, mỗi mã cấp độc lập, liệt kê theo thứ tự thao tác. Ký hiệu `R`, `W`, `M` lần lượt là hậu tố `READ`, `WRITE`, `MANAGE` của tài nguyên hiện tại. Dấu / giữa các quyền hiện tại nghĩa là chấp nhận một trong số đó. “Xác thực” chỉ yêu cầu qua middleware đăng nhập tại route.

Các đường dẫn bên dưới tính từ điểm gắn router trong `src/modules/index.js:57–86`. Giữ các GET `/health` công khai, chỉ trả trạng thái kỹ thuật. Mọi quyền dành cho người dùng đều yêu cầu phiên người dùng. Giới hạn shop, vendor, team hoặc chủ sở hữu phải khớp với chính quyền đang xét.

## Customer · /customers

**Ưu tiên sửa kiểm tra theo ID.** Danh sách và thống kê đi qua `scopedParams`. Chi tiết và timeline nhận ID mà thiếu ngữ cảnh người gọi. Ghi chú và trạng thái cũng tìm khách theo ID rồi ghi, dù đã nhận ngữ cảnh. Xem `src/modules/customer/controllers/customer.controller.js:33–57` và `src/modules/customer/services/customer.service.js:15–27,70–136`.

| Thao tác · dòng trong `src/modules/customer/routes/index.js` | Hiện tại | Quyền đề xuất |
|---|---|---|
| Danh sách, tổng hợp, CSV · 15–17 | CUSTOMERS R/W/M | `CUSTOMERS:LIST`, `CUSTOMERS:READ_SUMMARY`, `CUSTOMERS:EXPORT` |
| Chi tiết, lịch sử · 18–19 | CUSTOMERS R/W/M | `CUSTOMERS:READ_DETAIL`, `CUSTOMERS:READ_TIMELINE` |
| Thêm ghi chú, đổi trạng thái · 20–21 | CUSTOMERS W/M | `CUSTOMERS:ADD_NOTE`, `CUSTOMERS:UPDATE_CARE_STATUS` |
| Trường tài chính trong mọi phản hồi | Nằm trong DTO khách | Thêm `CUSTOMERS:READ_FINANCIALS` cho doanh thu, giá vốn và giá trị đơn trung bình |

- Lọc theo shop trước khi phân trang, tổng hợp hoặc ghi. Với khách thuộc nhiều shop, chỉ trả quan hệ và số liệu được phép. Bộ lọc hiện dùng `shops.shopId`, còn DTO có cả mảng shop, ID đơn và tổng tiền (`src/modules/customer/repositories/customer.repository.js:21–22`, `src/modules/customer/dtos/customer.dto.js:14–32`). Ẩn dữ liệu chưa tách được theo shop. Với ghi chú, sự kiện hoặc trạng thái dùng chung, yêu cầu quyền trên mọi shop liên quan cho đến khi tách được dữ liệu. Chi tiết không kèm lịch sử nếu thiếu quyền đọc lịch sử.
- **Kiểm thử** với người chỉ được thêm ghi chú ở A. Từ chối khách chỉ thuộc B, khách A+B có trạng thái chung và payload kèm `careStatus`. Tương tự, đổi trạng thái kèm `note` phải đủ hai quyền trước lần ghi đầu tiên (`src/modules/customer/validators/customer.validator.js:32–40`). Từ chối cả GET CSV và POST `/export.csv/_search` nếu thiếu quyền xuất. Áp dụng cùng chính sách cho các cặp GET và POST do `src/shared/utils/batchSearch.js:20–23` tạo.

## Shop · /shops

| Thao tác · dòng trong `src/modules/shop/routes/index.js` | Hiện tại | Quyền đề xuất | Phạm vi |
|---|---|---|---|
| Danh sách · 22–26 | Xác thực, service lọc theo SHOPS R hoặc ORDERS, FINANCE R/W | `SHOPS:LIST` | Shop được cấp |
| Chọn shop trong bộ lọc nghiệp vụ | Dùng chung danh sách | `SHOPS:LOOKUP` | Chỉ ID, tên, mã. Giao với tập shop của thao tác liên quan |
| Tạo · 27–32 | SHOPS W toàn cục | `SHOPS:CREATE` | Toàn cục |
| Chi tiết, đổi trạng thái · 33–44 | SHOPS R, W theo shop | `SHOPS:READ_DETAIL`, `SHOPS:CHANGE_STATUS` | Shop trong URL |

Giữ đồng bộ trạng thái với Auth và kiểm tra thời hạn khi lấy danh sách (`src/modules/shop/services/shop.service.js:13–19,33–68,113–119`). **Kiểm thử** cho người chỉ tra cứu shop A thấy đúng tùy chọn A, không xem chi tiết, tạo shop hay đổi trạng thái. Quyền thao tác đơn không tự mở danh sách quản trị shop.

## Catalog · /catalog

| Thao tác · dòng trong `src/modules/catalog/routes/index.js` | Hiện tại | Quyền đề xuất |
|---|---|---|
| Nhóm sản phẩm · 33–49 | Xác thực khi liệt kê, CATALOG W khi ghi | `PRODUCT_GROUPS:LIST`, `PRODUCT_GROUPS:CREATE`, `PRODUCT_GROUPS:UPDATE` |
| Mẫu nội bộ · 51–73 | Xác thực khi liệt kê, CATALOG R/W khi xem, W khi ghi | `INTERNAL_TEMPLATES:LIST`, `INTERNAL_TEMPLATES:CREATE`, `INTERNAL_TEMPLATES:READ`, `INTERNAL_TEMPLATES:UPDATE` |
| Tùy chọn, tải tài sản lên, tổng hợp · 75–86,107–110 | Xác thực, CATALOG W, xác thực | `LISTINGS:LOOKUP`, `CATALOG_ASSETS:UPLOAD`, `LISTINGS:READ_SUMMARY` |
| Danh sách, CSV, chi tiết, biến thể · 88–99,111–117 | CATALOG R/W | `LISTINGS:LIST`, `LISTINGS:EXPORT`, `LISTINGS:READ`, `LISTING_VARIANTS:LIST` |
| Tạo, sửa listing và biến thể · 100–105,119–120,135–140 | CATALOG W | `LISTINGS:CREATE`, `LISTINGS:UPDATE`, `LISTING_VARIANTS:CREATE`, `LISTING_VARIANTS:UPDATE` |
| Yêu cầu PSD cho listing hoặc biến thể, áp dụng hàng loạt · 118,121–122 | CATALOG W | `LISTINGS:REQUEST_PSD`, `LISTING_VARIANTS:REQUEST_PSD`, `LISTING_VARIANTS:APPLY_PSD_BATCH` |
| Duyệt, từ chối · 123–134 | CATALOG W | `LISTINGS:APPROVE`, `LISTINGS:REJECT` |

Nhóm, mẫu và kho tài sản chung dùng quyền toàn cục. Listing dùng shop hoặc tập listing được phân công theo cá nhân, team. Thay điều kiện tên role `TEAM_LEADER` bằng quyền đọc tương ứng tại team, giữ giới hạn seller. Kiểm tra cả listing cha và từng biến thể đích (`src/modules/catalog/services/listing.service.js:478–489,569–607,647–686,831–852`). **Kiểm thử** người sửa listing không duyệt qua route duyệt hay PATCH trạng thái, không xuất CSV, không áp PSD sang shop khác.

## Mapping · /mapping

| Thao tác · dòng trong `src/modules/mapping/routes/index.js` | Hiện tại | Quyền đề xuất |
|---|---|---|
| Shop được soạn quy tắc · 15–20 | MAPPING W | `MAPPING:LOOKUP_SHOPS` |
| Xem trước, tìm xung đột, lịch sử · 22–41 | MAPPING R | `MAPPING:PREVIEW_RULE`, `MAPPING:CHECK_CONFLICTS`, `MAPPING:READ_HISTORY` |
| normalization-rules, semantic-rules, value-aliases · 43–125 | MAPPING R hoặc W tùy thao tác | `NORMALIZATION_RULES`, `SEMANTIC_RULES`, `VALUE_ALIASES` có từng bộ quyền riêng bên dưới |
| vendor-routing-rules, sku-config-rules, sku-normalize-rules · 127–216 | MAPPING R hoặc W tùy thao tác | `VENDOR_ROUTING_RULES`, `SKU_CONFIG_RULES`, `SKU_NORMALIZE_RULES` có từng bộ quyền riêng |
| Xếp thứ tự, mô phỏng kích hoạt, kích hoạt, xem backfill · 141–146,218–237 | MAPPING W, riêng backfill R/W | `VENDOR_ROUTING_RULES:REORDER`, `SKU_NORMALIZE_RULES:PREVIEW_ACTIVATION`, `SKU_NORMALIZE_RULES:ACTIVATE`, `SKU_NORMALIZE_RULES:READ_BACKFILL` |
| Xem trước, tra vendor và sản phẩm, tìm ứng viên · 239–279 | MAPPING R | `FULFILLMENT_PLANS:PREVIEW`, `FULFILLMENT_PLANS:LOOKUP_VENDOR_PRODUCTS`, `FULFILLMENT_PLANS:SEARCH_CANDIDATES` |
| Kiểm tra lại, chọn, xem kế hoạch | MAPPING W, riêng xem R | `FULFILLMENT_PLANS:RECHECK`, `FULFILLMENT_PLANS:SELECT`, `FULFILLMENT_PLANS:READ` |

Vào Orders → No cost center để xem đơn đang hoạt động thiếu cost center. Chọn vendor và kiểm tra lại từng mặt hàng dùng quyền riêng theo shop.

Tab cấu hình cần quyền LIST hoặc CREATE của loại quy tắc tương ứng. Mapping Cost Center gộp ba chế độ với các quyền riêng biệt cho SEMANTIC_RULES, VALUE_ALIASES và NORMALIZATION_RULES. Mỗi loại quy tắc có bốn quyền riêng. Ví dụ `SKU_CONFIG_RULES:LIST`, `SKU_CONFIG_RULES:READ`, `SKU_CONFIG_RULES:CREATE`, `SKU_CONFIG_RULES:UPDATE`. Kiểm tra theo loại thực lưu, kể cả khi nhiều URL dùng chung `getNormalizationRule`. Preview, xung đột và lịch sử chỉ trả dữ liệu quy tắc được đọc. Giữ yêu cầu toàn cục khi sửa quy tắc chung, kiểm tra cả phạm vi nguồn và đích khi đổi shop. Kế hoạch lấy shop từ order item. Xem `src/modules/mapping/services/mappingRule.service.js:70–82,112–148,425–431,711–743`.

**Kiểm thử** người được chọn kế hoạch không chỉnh routing. Người được sửa rule A không kích hoạt, đổi thứ tự hoặc sửa bản toàn cục bằng cách bỏ shop. Không thể mở rule khác loại qua URL alias.

## Vendor · /vendors

Các quyền vendor được kiểm tra toàn cục. Khi tắt phân quyền theo thao tác, GET dùng `VENDORS:READ` và thao tác ghi dùng `VENDORS:WRITE`. Hai danh sách chọn `/options` và `/products/options` chấp nhận một trong hai quyền này. Danh sách `/migration/product-type-options` yêu cầu `VENDORS:WRITE`.

Khi bật phân quyền theo thao tác, mỗi danh sách chọn yêu cầu một quyền tương ứng trong [ma trận](routes.csv). Ba API này chỉ trả bản ghi đang hoạt động, gồm ID, mã, tên và thông tin nhà cung cấp cần cho thao tác. Quyền chọn không cấp quyền đọc danh sách đầy đủ, giá hay cấu hình tích hợp.

| Thao tác · dòng trong `src/modules/vendor/routes/index.js` | Quyền đề xuất |
|---|---|
| Danh sách, tạo, xem, sửa vendor · 14–25,214–225 | `VENDORS:LIST`, `VENDORS:CREATE`, `VENDORS:READ_DETAIL`, `VENDORS:UPDATE` |
| Sản phẩm · 27–38,95–113 | `VENDOR_PRODUCTS:LIST`, `VENDOR_PRODUCTS:CREATE`, `VENDOR_PRODUCTS:READ`, `VENDOR_PRODUCTS:UPDATE`, `VENDOR_PRODUCTS:CLONE`, `VENDOR_PRODUCTS:SYNC` |
| CSV · products/export.csv, products/import-csv | `VENDOR_PRODUCTS:LIST` + `VENDOR_PRODUCTS:EXPORT` để xuất. `VENDOR_PRODUCTS:IMPORT` để tạo, `VENDOR_PRODUCTS:IMPORT_CATALOG` để cập nhật. Dòng có thay đổi Cost Center cần thêm `VENDOR_COST_CENTERS:IMPORT` khi tạo hoặc `VENDOR_COST_CENTERS:UPDATE` khi sửa. |
| Migration review và gán nhóm · 58–69 | `VENDOR_MIGRATION:READ`, `VENDOR_MIGRATION:ASSIGN_GROUP` |
| Cost center · 70–94 | `VENDOR_COST_CENTERS:LIST`, `VENDOR_COST_CENTERS:CREATE`, `VENDOR_COST_CENTERS:IMPORT`, `VENDOR_COST_CENTERS:UPDATE`, `VENDOR_COST_CENTERS:CLONE` |
| Cấu hình, production lines, cập nhật, thử kết nối, xóa, làm mới thông tin xác thực · 115–150 | `VENDOR_INTEGRATIONS:READ_CONFIG`, `VENDOR_INTEGRATIONS:LIST_LINES`, `VENDOR_INTEGRATIONS:UPDATE_CONFIG`, `VENDOR_INTEGRATIONS:TEST_CONNECTION`, `VENDOR_INTEGRATIONS:DELETE_CONFIG`, `VENDOR_INTEGRATIONS:REFRESH_CREDENTIAL` |
| Catalog nhà cung cấp và nhập từ xa · 151–200 | Xem cần `VENDOR_INTEGRATIONS:READ_CATALOG`. Đồng bộ cần thêm `VENDOR_INTEGRATIONS:IMPORT_CATALOG`. |
| Đơn BeeFul, Lenful và tracking Lenful · 154,201–212 | `VENDOR_INTEGRATIONS:READ_ORDER`, `VENDOR_INTEGRATIONS:READ_TRACKING` |

Ràng buộc product, cost center, provider với vendor thật. Đơn ngoài hệ thống cần đối chiếu cả shop liên quan, không cho xem bằng quyền catalog. **Kiểm thử** người nhập sản phẩm không xoay khóa, đọc cấu hình, xem giá vốn hoặc nhập cost center lồng trong file. Không trả bí mật ngay cả khi được đọc cấu hình.

## Integration · /integration và /hr/integrations

Điểm gắn tại `src/modules/integration/routes/index.js:12–16` và `src/modules/integration/index.js:6–8`. Mã nguồn dưới đây tính từ thư mục `src/modules/integration/`.

### Thao tác người dùng theo shop

| Nhóm và thao tác | Hiện tại | Quyền đề xuất |
|---|---|---|
| external-order-imports · lịch sử, chi tiết, tiến độ, lỗi, raw records | ORDERS R/W | `ORDER_IMPORTS:LIST`, `ORDER_IMPORTS:READ`, `ORDER_IMPORTS:READ_PROGRESS`, `ORDER_IMPORTS:READ_ISSUES`, `ORDER_IMPORTS:READ_RAW` |
| Excel, Etsy, tài sản Etsy, manifest, xử lý lỗi, chạy lại job, chạy lại hậu xử lý | ORDERS W | `ORDER_IMPORTS:IMPORT_EXCEL`, `ORDER_IMPORTS:IMPORT_ETSY`, `ORDER_IMPORTS:UPLOAD_ETSY_ASSET`, `ORDER_IMPORTS:ATTACH_ETSY_MANIFEST`, `ORDER_IMPORTS:UPDATE_ISSUE`, `ORDER_IMPORTS:RETRY`, `ORDER_IMPORTS:RETRY_POST_IMPORT` |
| amazon-tracking-submissions · danh sách, chi tiết, theo command, preview, tracking-orders | ORDERS hoặc SHIPMENTS R/W | `TRACKING_SUBMISSIONS:LIST`, `TRACKING_SUBMISSIONS:READ`, `TRACKING_SUBMISSIONS:READ_RESULT`, `TRACKING_SUBMISSIONS:PREVIEW`, `TRACKING_SUBMISSIONS:LIST_ORDERS` |
| Tạo lượt gửi, sửa trạng thái thủ công | ORDERS/SHIPMENTS W, riêng trạng thái SHIPMENTS W | `TRACKING_SUBMISSIONS:CREATE`, `TRACKING_SUBMISSIONS:UPDATE_MANUAL_STATUS` |
| extension-commands · agents, management-agents, commands | ORDERS hoặc FINANCE R/W, management nhận cả CATALOG R/W | `EXTENSION_AGENTS:LIST`, `EXTENSION_AGENTS:READ_MANAGEMENT`, `EXTENSION_COMMANDS:LIST` |
| POST commands theo type | ORDERS hoặc FINANCE W | `EXTENSION_COMMANDS:IMPORT_NEW_ORDERS`, `EXTENSION_COMMANDS:IMPORT_ADS_SPEND`, `EXTENSION_COMMANDS:IMPORT_TRANSACTIONS`, `EXTENSION_COMMANDS:IMPORT_SETTLEMENTS`, `EXTENSION_COMMANDS:UPLOAD_TRACKING`, `EXTENSION_COMMANDS:TEST_CONNECTION` |
| Lịch đơn và lịch tracking | ORDERS hoặc FINANCE R/W khi xem, W khi ghi | `ORDER_SCHEDULES:LIST`, `ORDER_SCHEDULES:UPDATE`, `TRACKING_SCHEDULES:LIST`, `TRACKING_SCHEDULES:UPDATE`, `TRACKING_SCHEDULES:RUN` |
| Lịch tài chính | FINANCE R/W khi xem, W khi ghi | `FINANCE_SCHEDULES:LIST`, `FINANCE_SCHEDULES:UPDATE`, `FINANCE_SCHEDULES:RUN` |
| listing-image-sync · lịch, job và điều khiển job | CATALOG R/W khi xem, W khi ghi | `LISTING_IMAGE_SYNC:LIST_SCHEDULES`, `LISTING_IMAGE_SYNC:UPDATE_SCHEDULE`, `LISTING_IMAGE_SYNC:LIST`, `LISTING_IMAGE_SYNC:READ`, `LISTING_IMAGE_SYNC:CREATE`, `LISTING_IMAGE_SYNC:PAUSE`, `LISTING_IMAGE_SYNC:RESUME`, `LISTING_IMAGE_SYNC:RETRY` |

- **Import** giữ kiểm tra shop lấy từ job khi truy cập bằng ID, kể cả manifest. Xem `externalOrderImport/routes/externalOrderImport.routes.js:12–62`, `externalOrderImport/services/externalOrderImport.service.js:71–113,368–388`, `externalOrderImport/services/etsyCustomizationManifest.service.js:8–20`.
- **Tracking** cần đổi đồng thời route và service. Route cho phép SHIPMENTS nhưng tạo và preview còn yêu cầu ORDERS theo shop (`amazonTrackingSubmission/routes/amazonTrackingSubmission.routes.js:8–17`, `amazonTrackingSubmission/services/amazonTrackingSubmission.service.js:396–397,588–605,911–954`). Áp cùng quyền gửi cho đường vòng tạo lệnh tải tracking hoặc đặt lịch tự gửi nếu cùng hiệu ứng.
- **Lệnh và lịch** chỉ chọn đúng một quyền theo `type` đã xác thực. Không dùng phép OR ở router làm quyết định cuối. Lọc danh sách lệnh theo nguồn được xem. Khi đặt lịch, chạy ngay hoặc tạo lệnh gián tiếp, kiểm tra thêm quyền thực thi tương ứng với nguồn và shop. Từ chối loại lạ. Xem `extensionCommand/routes/extensionCommand.routes.js:6–22`, `extensionCommand/validators/extensionCommand.validator.js:8`, `extensionCommand/services/extensionCommand.service.js:88–105,368–371,400–430,447–476`.
- **Kiểm thử** người được nhập Ads không chạy Settlement bằng đổi type hoặc source. Người được xem preview không tạo lượt gửi, đổi trạng thái hay kích hoạt lịch. Job A không nhận file của máy B.

### Teams và máy chấm công

| Thao tác | Hiện tại | Quyền đề xuất và phạm vi |
|---|---|---|
| teams/status, link, subscription | SYSTEM:CONFIG hoặc USERS R/W khi xem, W khi ghi | `TEAMS:READ_STATUS` toàn cục, `TEAMS:LINK_ACCOUNT` chính mình, `TEAMS:ENSURE_SUBSCRIPTION` toàn cục |
| teams/oauth/status, oauth/start, sync/:conversationId | Xác thực | `TEAMS:READ_OAUTH_STATUS`, `TEAMS:START_OAUTH` chính mình, `TEAMS:SYNC_CONVERSATION` kèm tư cách thành viên |
| sql-attendance/status và sync | HR_INTEGRATIONS hoặc HR_ATTENDANCE M | `ATTENDANCE_SYNC:READ_STATUS`, `ATTENDANCE_SYNC:RUN` toàn cục |
| device-control, schedule, runs, cancel | Cùng hai quyền M nhưng yêu cầu toàn cục | `ATTENDANCE_DEVICES:READ_STATUS`, `ATTENDANCE_DEVICES:UPDATE_SCHEDULE`, `ATTENDANCE_DEVICES:RUN`, `ATTENDANCE_DEVICES:CANCEL` toàn cục |

**Kiểm thử** từ chối đồng bộ hội thoại khi người gọi không tham gia. Hiện controller chỉ chuyển ID tới service (`teamsChat/routes/teamsChat.routes.js:8–29`, `teamsChat/controllers/teamsAdmin.controller.js:92–94`, `teamsChat/services/teamsSync.service.js:640–655`). Từ chối quyền phòng ban dùng để đồng bộ chấm công toàn hệ thống, cả chạy trực tiếp lẫn đưa vào hàng đợi (`sqlAttendance/routes/index.js:13–30`, `sqlAttendance/controllers/sqlAttendance.controller.js:3–14`).

### Danh tính máy và callback

- **Extension** hiện có `ORDERS:WRITE` và `FINANCE:WRITE` tại một shop (`src/modules/auth/services/extensionToken.service.js:66–83`, `src/modules/auth/middlewares/authenticate.js:43–48`). Đề xuất chỉ cấp khả năng máy theo mục đích đã đăng ký. Nhánh máy của Excel, Etsy, upload và manifest phải lấy shop từ token, kiểm tra chủ job. Đối chiếu các phiên bản extension đang dùng trước khi giới hạn thêm các API đọc tiến độ.
- **Các đường dẫn /agent/** chỉ nhận extension đúng shop và agent. Giới hạn heartbeat, danh sách, tự yêu cầu import đơn hoặc Ads và claim theo loại tác vụ được cấp. Gắn start, renew, complete, tracking payload, cập nhật trạng thái, truy vấn và trả ảnh, pause với command, ID con và lease còn hạn. Giữ ràng buộc hiện có ở `listingImageSync/services/listingImageSync.service.js:203–218` nhưng thay kiểm tra ORDERS W bằng quyền máy đồng bộ ảnh. Xem `extensionCommand/routes/extensionCommand.routes.js:23–37`, `extensionCommand/services/extensionCommand.service.js:48–53,72–80`, `listingImageSync/routes/listingImageSync.routes.js:9–27`. Thử từ chối JWT người dùng và lease của agent khác.
- **Thiết bị và callback** giữ xác thực thiết bị cho poll, renew, finish, punches. Ràng buộc kết quả với phiên chạy của máy. Webhook Teams xác minh theo giao thức nhà cung cấp, callback OAuth xác minh state dùng một lần gắn với tài khoản khởi tạo. Kiểm thử sai danh tính và phát lại. Không cấp các đường này cho role người dùng.

Giới hạn của rà soát này là mã nguồn router và các luồng service nêu trên. Đã đọc trực tiếp các đường dẫn liên quan do metadata chỉ mục thay đổi và vendor bị loại khỏi chỉ mục. Chưa xác minh phân quyền thực tế trong DB, hành vi máy khách hay tích hợp bên ngoài. Các kiểm thử nêu trên là tiêu chí nghiệm thu khi triển khai.
