# Quản trị truy cập, tài chính và báo cáo

Phân tích tại `34393df4`. Xem [bảng theo API](routes.csv) để tra đầy đủ mã cơ sở. Các điều kiện theo dữ liệu, trạng thái và trường bên dưới phải được kiểm tra thêm. Trong các bảng, `X:{A,B}` tương ứng hai quyền riêng `X:A` và `X:B`.

## Auth

`src/modules/auth/routes/index.js:11–31` và các route quản trị phía dưới dùng `AUTH:READ` và `AUTH:WRITE`. Riêng WRITE xuất hiện trên 28 dòng Auth, kể cả GET danh sách token. Bảy dòng Organization còn nhận cùng mã. Service đã có kiểm tra riêng cho SUPER_ADMIN và bảo vệ tài khoản quản trị cuối cùng (`authAdmin.service.js:155–205` trong `src/modules/auth/services/`). Phải bảo toàn các điều kiện này.

| Nhóm thao tác | Quyền đề xuất | Giới hạn |
|---|---|---|
| Danh bạ tài khoản, chi tiết, tạo, lưu trữ, đổi trạng thái | `ACCOUNTS:{LIST,READ,CREATE,ARCHIVE,CHANGE_STATUS}` | Quản trị tài khoản global. LIST chỉ trả dữ liệu tối thiểu, READ không tự mở chi phí hay phân quyền. Tạo mới hiện bắt buộc assignments, cần thêm quyền gán từng role. |
| Email, mật khẩu, phiên, chi phí | `ACCOUNTS:{CHANGE_EMAIL,RESET_PASSWORD,REVOKE_SESSIONS,READ_OPERATING_COST,UPDATE_OPERATING_COST}` | Tách quyền đọc trường chi phí. Không cho dùng đổi email hay reset để tiếp quản tài khoản có quyền cao hơn. |
| Gán role, sửa, thu hồi | `ACCESS_ASSIGNMENTS:{READ,GRANT,UPDATE,REVOKE}` | Kiểm tra cả scope cũ và mới. UPDATE chỉ sửa thời hạn trong giới hạn được ủy quyền. Đổi role, đổi quyền hoặc kích hoạt lại cần kiểm tra phần cấp và thu hồi thực tế. |
| Thay quyền global, thay hàng loạt, thu hồi hàng loạt | `ACCESS_ASSIGNMENTS:{REPLACE_GLOBAL,BULK_REPLACE_GLOBAL,BULK_REVOKE_GLOBAL}` | Chỉ global. Kèm GRANT khi thêm và REVOKE khi bỏ. Hai API bulk hiện tác động lên assignment global, không xóa assignment từng shop. |
| Danh mục role, permission và scope | `ROLES`, `PERMISSIONS`, `SCOPES` có mã riêng cho từng thao tác trong CSV | Chỉ global. Khóa mã định danh đã dùng. Sửa tên, mô tả không được đổi code. Tạo permission trong DB không tự kích hoạt API chưa có chính sách. |
| Thay bộ quyền của role | `ROLES:{GRANT_PERMISSION,REVOKE_PERMISSION}`, `SCOPED_ROLES:{READ,SET_PERMISSIONS}` | Phân biệt role toàn hệ thống và rule tại một scope cụ thể. Kiểm tra danh sách chênh lệch, kể cả khi truyền `permissionIds` qua POST/PATCH role. |
| Token extension | `EXTENSION_TOKENS:{LIST,CREATE,REVOKE}` | Theo shop đích. Giới hạn mục đích, môi trường, thời hạn. Token chỉ hiện một lần khi phát hành. |

**Ngăn tự nâng quyền.** Chỉ cho phép cấp nếu người thao tác có GRANT, có quyền đó tại đích và quyền nằm trong danh sách được phép ủy quyền. Mặc định danh sách rỗng. Quyền hệ thống nhạy cảm và SUPER_ADMIN chỉ được thay đổi qua nhánh quản trị đặc biệt. Không cho tự sửa quyền hoặc chỉnh role đang gán cho chính mình để tăng đặc quyền. Kiểm tra hiệu ứng trên mọi người nhận khi sửa role dùng chung. Khóa phiên bản bản ghi trong transaction, kiểm tra lại trước ghi, ghi audit thay đổi và vô hiệu cache người bị ảnh hưởng. Cùng quy tắc áp dụng cho gán từ HR, chuyển team, thay role và thao tác hàng loạt.

- `src/modules/auth/validators/auth.validator.js:112–225` cho thấy nhiều đường thay quyền qua payload. `src/modules/auth/services/authAdmin.service.js:526–710,1229–1274` thay bộ global hoặc cả rule theo scope. UI sửa quyền một user ở shop phải chọn đúng assignment, không gọi API thay bộ global hay sửa rule của cả role.
- `src/modules/auth/controllers/extensionToken.controller.js:25–43` và `src/modules/auth/services/extensionToken.service.js:12–16,36–101` cho thấy cấp token kiểm tra shop hoạt động, thu hồi còn kiểm tra ORDERS:WRITE. Khi xác thực, token có ORDERS:WRITE và FINANCE:WRITE trong shop. Thay bằng danh sách thao tác máy theo mục đích, giới hạn ở API có nhánh máy. Cấm dùng token làm người quản trị. Đối chiếu [các lệnh extension](commerce.md) trước khi chuyển token cũ.
- Giữ điều kiện riêng cho đăng nhập, đăng ký khi được bật, OAuth, refresh, logout và xác minh tài khoản. Các thao tác `/me` chỉ trên tài khoản người dùng của chính phiên đó. Không lấy ID từ payload.

**Ca nghiệm thu** — người chỉ có RESET_PASSWORD không thể đổi role, tạo token, thay email hoặc reset quản trị cấp cao. Người có UPDATE_METADATA không được thêm permission qua PATCH. Thử cả override rỗng, xóa override, gán tạm thời, đổi shop, xử lý đồng thời và giữ ít nhất một SUPER_ADMIN hoạt động.

## Finance

`src/modules/finance/routes/index.js:19–21` cho đọc bằng FINANCE:READ, FINANCE:WRITE hoặc REPORTS:READ. `src/modules/finance/services/financeAccess.service.js:7–76` cũng nhận hai quyền sau cho một số truy vấn đọc. Service dựng điều kiện theo seller, shop, team, department hoặc own. Settlement dùng phạm vi hẹp hơn. Vì vậy thay riêng middleware sẽ để lại các kiểm tra cũ.

| Hoạt động | Mã cơ sở đề xuất và điều kiện |
|---|---|
| Snapshot, tổng theo đơn và xuất | `FINANCE_SNAPSHOTS:{LIST,READ,READ_SUMMARY,EXPORT}`. Xuất cần LIST cùng scope. Lọc theo order/item trước khi tính tổng, kể cả các bản ghi thiếu snapshot. |
| Tính lại | `FINANCE_SNAPSHOTS:{RECALCULATE_ITEM,RECALCULATE_ORDER,BULK_RECALCULATE}`. Chạy lô cần quyền từng đơn. |
| Nhập file, xem dữ liệu gốc | `FINANCE_IMPORTS:IMPORT_…` và `FINANCE_IMPORTS:READ_…` tách từng nguồn ADS, TRANSACTIONS, SETTLEMENTS. Chọn đúng quyền từ sourceType đã validate. Không lấy quyền đọc Ads để xem giao dịch. Token máy chỉ được nhập đúng nguồn hoặc kiểm tra hoàn tất theo shop trong token và mục đích đã cấp. |
| Lịch sử import, xử lý lại | `FINANCE_IMPORTS:{LIST,READ,CHECK_SETTLEMENT,REPROCESS}`. Xem batch chỉ trả metadata. Xử lý lại cần thêm quyền nhập của đúng nguồn, theo shop của batch. |
| Đối soát, hoàn tiền | `SETTLEMENTS:{LIST,READ,READ_RECONCILIATION,RECONCILE}`, `REFUNDS:{LIST_UNALLOCATED,READ_REVIEWS,ALLOCATE,CONFIRM}`. Đối chiếu shop của settlement, refund và mọi item trước ghi. |
| Ads, dòng tiền, bộ lọc | `ADS_MAPPINGS:{READ,UPSERT}`, `ADS_IMPORTS:READ_UNASSIGNED`, `CASH_FLOW:READ`, `FINANCE:LIST_FILTERS`. Mappings chuyển shop cần quyền hai đầu. Dữ liệu chưa xác định shop chỉ cho global. Tùy chọn lọc phải giao với phạm vi của truy vấn đích. |
| Chỉ tiêu tháng | `REVENUE_TARGETS:{READ,UPDATE}` global. Hiện PUT dùng middleware đọc nhưng `monthlyRevenueTarget.service.js:7–24` còn yêu cầu REPORTS:READ global, loại personal seller và kiểm tra global admin khi ghi. Không kết luận người chỉ có READ ghi được. |

Bổ sung `FINANCE_SNAPSHOTS:READ_COST` và `FINANCE_SNAPSHOTS:READ_PROFIT` cho trường nhạy cảm, kể cả dữ liệu lồng trong Order, Dashboard và CSV nếu trả chi tiết snapshot. Không trả các số hạng cho phép tính ngược giá vốn bị ẩn. Xem `src/modules/finance/controllers/financeImport.controller.js:38–105` và `src/modules/finance/validators/financeSnapshot.validator.js:85–97` về nguồn và shop của file.

**Ca nghiệm thu** — người chỉ nhập Ads ở A không nhập settlement, chạy lại lô giao dịch, đổi mapping sang B hay xác nhận refund. Người xem báo cáo tổng hợp không đọc snapshot chi tiết, kể cả qua ID và POST tìm kiếm. Batch không đủ quyền phải dừng trước khi lưu hoặc đưa vào hàng đợi.

## Report và Dashboard

`src/modules/report/routes/index.js` dùng REPORTS:READ cả cho xuất CSV. `routes/dashboard.routes.js:7–9` còn nhận quyền Order/Catalog. `services/dashboard.service.js:9–49` đã tách từng phần phản hồi. Giữ cách tách phần, thay điều kiện bằng quyền của đúng dữ liệu.

| Nhóm | Quyền độc lập |
|---|---|
| Dashboard | `DASHBOARD:{READ_ORDERS,READ_LISTINGS,READ_PROFIT,READ_RANKING}` cho số tổng hợp và `REVENUE_TARGETS:READ` global cho chỉ tiêu. Quyền xem widget không mở drill-down. |
| Quảng cáo | `REPORTS:{READ_ADS_CHANNEL,READ_ADS_DAILY,READ_ADS_SELLER,READ_ADS_SELLER_DAILY}` |
| Tài chính | `REPORTS:{READ_COVERAGE,READ_DAILY,READ_DAILY_PROFIT,READ_ORDER_PROFIT,READ_SELLER,READ_SELLER_DAILY,READ_TEAM}` |
| Kinh doanh, vận hành | `REPORTS:{READ_PRODUCT_SALES,READ_BUYERS,READ_VENDOR,READ_OPERATIONS,LIST_FILTERS}` |
| File tổng hợp | `REPORTS:EXPORT` kèm quyền đọc mọi phần thực sự xuất, tính giao phạm vi, từ chối nếu thiếu quyền. |

`src/modules/report/services/report.service.js:34–98,861–877` dựng scope rồi gọi các public port, có chỗ chuyển sang system. Truyền phạm vi đã giới hạn, không bỏ điều kiện khi chuyển ngữ cảnh. File hiện gom sáu phần. Ngoài các quyền cố định trong CSV, yêu cầu READ_DAILY_PROFIT cho nhánh lợi nhuận chi tiết hoặc READ_DAILY cho nhánh ngày. Chọn nhánh theo yêu cầu cụ thể được phép, không tự cấp lợi nhuận vì có global. Mọi báo cáo có cột lợi nhuận, kể cả phần theo seller, cần `REPORTS:READ_PROFIT` để trả cột này. Cắt cả dữ liệu dẫn xuất, tổng, thứ hạng và cột xuất tương ứng. Cache báo cáo phải phân biệt phạm vi, bộ trường được phép và phiên bản quyền.

**Ca nghiệm thu** — chỉ xem sản phẩm không mở báo cáo người mua, dashboard lãi, CSV hay Finance. Người có READ_TEAM ở A và READ_SELLER ở B phải nhận đúng phạm vi từng phần. Xóa quyền xong không được thấy dữ liệu cũ qua cache. Dashboard không có phần nào được phép thì trả 403. Phần bị ẩn không được đánh dấu lỗi hệ thống.
