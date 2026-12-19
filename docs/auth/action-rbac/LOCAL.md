# Kiểm thử RBAC theo thao tác trên máy local

## Môi trường thử

Bản thử sử dụng [Portal local](http://127.0.0.1:5197) và API tại `http://127.0.0.1:3017/api`. MongoDB chạy replica set `rbacPilot` tại `127.0.0.1:27019`, database `lng_rbac_pilot_1217`. Dữ liệu giả lập gồm ba shop A, B, C và các đơn RBAC-A, RBAC-B, RBAC-C. Mật khẩu thử nằm ngoài Git. Dùng hai cửa sổ trình duyệt với hai hồ sơ riêng để kiểm tra đồng thời.

| Tài khoản local | Phạm vi | Kết quả mong đợi |
|---|---|---|
| `admin@rbac.test` | SUPER_ADMIN global | Mở cả ba shop. Chỉnh quyền tại Accounts → Access Editor. |
| `cs@rbac.test` | CS_OPERATOR ở A và ORDER_VIEWER ở B | A xem khách, sửa địa chỉ và ghi chú CS. B chỉ đọc, ẩn thông tin khách. Không xem C, xuất CSV, sửa số lượng hay hủy mặt hàng. |
| `viewer@rbac.test` | ORDER_VIEWER ở B | Xem B, không có thao tác ghi. |

1. Đăng nhập admin. Mở [quyền của CS trong bộ dữ liệu mẫu](http://127.0.0.1:5197/auth/accounts/6b23aa98b69e9a79a62f7df1/access). Chọn nút chỉnh quyền riêng tại dòng **CS_OPERATOR** của A.
2. Tìm `UPDATE_CS_NOTE`, bỏ chọn `ORDERS:UPDATE_CS_NOTE` rồi lưu. Còn 7 trong 8 quyền. Chuyển lại cửa sổ CS. Dữ liệu của B giữ nguyên, CS vẫn đọc A. Gọi PATCH ghi chú tại A bằng phiên cũ phải nhận 403.
3. Chọn **Restore inherited permissions** để khôi phục quyền từ role và các quyền bổ sung. Mảng rỗng `[]` tắt toàn bộ quyền của riêng assignment đó. Giá trị `null` khôi phục kế thừa. Quyền từ assignment khác vẫn có hiệu lực.
4. Với thay đổi áp dụng chung cho mọi thành viên, sửa role ở **Access control**. Kiểm tra các assignment có override riêng trước khi kết luận một quyền đã bị thu hồi.

## Thử thêm các nghiệp vụ ngoài Order

Bộ dữ liệu local có thêm 26 tài khoản giới hạn bên dưới. Đăng nhập tài khoản cần thử trước khi mở đường dẫn của tài khoản đó. Link không tự đổi phiên. Các bản ghi trong bảng đã được tạo riêng trên máy thử, không phải tài khoản mặc định của ứng dụng.

| Email | Nghiệp vụ | Phạm vi | Thử thao tác và đối chiếu | Màn hình |
|---|---|---|---|---|
| `finance@rbac.test` | Tài chính | Shop B | Xem doanh thu đơn RBAC-B ($40). Giá vốn và lợi nhuận bị ẩn. Không xuất CSV, không đọc A. | [/portal/finance](http://127.0.0.1:5197/portal/finance) |
| `analyst@rbac.test` | Tài chính | Shop A + B | A thấy giá vốn $11, lãi $22. B chỉ thấy doanh thu $40. CSV chỉ có A. Không đọc C hay chạy tính lại. | [/portal/finance](http://127.0.0.1:5197/portal/finance) · [/portal/finance/transactions](http://127.0.0.1:5197/portal/finance/transactions) · [/portal/finance/settlements](http://127.0.0.1:5197/portal/finance/settlements) |
| `reports@rbac.test` | Báo cáo | Shop A | Xem báo cáo seller, team, lợi nhuận theo đơn với số tiền nhạy cảm bị ẩn. Không tải CSV, xem lợi nhuận chi tiết hoặc báo cáo Ads. | [/portal/reports](http://127.0.0.1:5197/portal/reports) |
| `manager@rbac.test` | Dashboard | Đơn B · tài chính A | Xem tổng đơn B và số tài chính A. Có thể đặt chỉ tiêu tháng toàn hệ thống. Không mở danh sách đơn, xuất báo cáo hay xem chi tiết tài chính. | [/portal/dashboard](http://127.0.0.1:5197/portal/dashboard) |
| `auditor@rbac.test` | Nhật ký | Toàn hệ thống | Xem danh sách và chi tiết audit, số tài khoản. Ẩn email người thao tác. Không xuất CSV hay đọc log máy chủ. | [/portal/audit](http://127.0.0.1:5197/portal/audit) · [/system/dashboard](http://127.0.0.1:5197/system/dashboard) |
| `directory@rbac.test` | Tài khoản | Toàn hệ thống | Xem danh sách và thông tin cơ bản của tài khoản. Ẩn giá vốn nhân sự, quyền và vai trò. Không đổi trạng thái. | [/auth/accounts](http://127.0.0.1:5197/auth/accounts) |
| `access@rbac.test` | Phân quyền | Toàn hệ thống | Xem vai trò, quyền, phạm vi, các phân công và tình trạng hệ thống. Không tạo vai trò hay cấp thêm quyền. | [/auth/access-control](http://127.0.0.1:5197/auth/access-control) · [/auth/accounts](http://127.0.0.1:5197/auth/accounts) · [/system/dashboard](http://127.0.0.1:5197/system/dashboard) |
| `designer@rbac.test` | Thiết kế | Shop A | Xem và bắt đầu task thiết kế. Task mẫu đã chuyển sang đang làm. Không duyệt thiết kế hoặc thao tác tại B. | [/portal/design/idea-tasks](http://127.0.0.1:5197/portal/design/idea-tasks) |
| `maker@rbac.test` | Sản xuất | Shop A | Mở chi tiết task sản xuất, cập nhật ghi chú thiết kế. Không xem dữ liệu cá nhân hóa hoặc thao tác ở B. | [/portal/production](http://127.0.0.1:5197/portal/production) |
| `tracking@rbac.test` | Vận chuyển | Shop A | Xem lô hàng và phần vận chuyển trong Fulfillment. Không xem dữ liệu chuyển nhà cung cấp hoặc sửa tracking. | [/portal/shipments](http://127.0.0.1:5197/portal/shipments) · [/portal/fulfillment](http://127.0.0.1:5197/portal/fulfillment) |
| `handoff@rbac.test` | Gửi nhà cung cấp | Shop A | Xem phiếu đã gửi và phần nhà cung cấp trong Fulfillment. Không gửi lại hay xem chi tiết vận chuyển. | [/portal/vendor-submissions](http://127.0.0.1:5197/portal/vendor-submissions) · [/portal/fulfillment](http://127.0.0.1:5197/portal/fulfillment) |
| `customqa@rbac.test` | Cá nhân hóa | Shop A | Xem payload và yêu cầu kiểm tra. Không đọc dữ liệu thô hay tự chuyển sang đã xử lý. | [/portal/customizations](http://127.0.0.1:5197/portal/customizations) |
| `librarian@rbac.test` | Thư viện | Toàn hệ thống | Xem danh sách và thông tin tệp mẫu. Không có quyền tải xuống hoặc công khai tệp. | [/portal/media](http://127.0.0.1:5197/portal/media) |
| `catalog@rbac.test` | Catalog | Shop A | Xem listing, tổng số và biến thể của A. Không xem listing của B hay sửa nội dung. | [/portal/catalog](http://127.0.0.1:5197/portal/catalog) |
| `care@rbac.test` | Chăm sóc khách | Shop A | Xem lịch sử và thêm ghi chú. Ẩn danh tính, doanh thu và không cho đổi trạng thái chăm sóc. | [/portal/customers](http://127.0.0.1:5197/portal/customers) |
| `carelead@rbac.test` | Chăm sóc khách | Shop A | Xem khách và doanh thu, đổi trạng thái chăm sóc. Không thêm ghi chú hoặc cập nhật gộp ghi chú với trạng thái. | [/portal/customers](http://127.0.0.1:5197/portal/customers) |
| `shopview@rbac.test` | Cửa hàng | Shop A | Xem thông tin cửa hàng A. Không chỉnh sửa shop hoặc mở chi tiết B. | [/portal/shops](http://127.0.0.1:5197/portal/shops) |
| `mapview@rbac.test` | Mapping | Shop A | Xem tổng hợp và quy tắc chuẩn hóa SKU. Không sửa quy tắc, không đọc danh sách mặt hàng chưa ghép. | [/portal/mapping](http://127.0.0.1:5197/portal/mapping) |
| `extview@rbac.test` | Tích hợp | Shop A | Xem agent và lịch sử lệnh của shop. Agent là dữ liệu mô phỏng. Không phát lệnh hoặc cấp token. | [/portal/extensions/logs](http://127.0.0.1:5197/portal/extensions/logs) |
| `vendorview@rbac.test` | Nhà cung cấp | Toàn hệ thống | Xem danh sách và thông tin nhà cung cấp. Không xem danh mục sản phẩm hoặc quản lý chuyển đổi. | [/portal/vendors](http://127.0.0.1:5197/portal/vendors) |
| `staff@rbac.test` | Cá nhân | Bản thân | Xem hồ sơ của mình, điểm của mình, đọc hội thoại tham gia, đánh dấu từng thông báo. Không đọc bảng lương, gửi tin nhắn, đánh dấu tất cả hoặc xem danh sách nhân viên. | [/hr/me/profile](http://127.0.0.1:5197/hr/me/profile) · [/portal/work-scores](http://127.0.0.1:5197/portal/work-scores) · [/portal/chat](http://127.0.0.1:5197/portal/chat) |
| `hrofficer@rbac.test` | Nhân sự | Phòng A | Xem thông tin định danh và cập nhật hồ sơ công việc trong phòng A. Không xem ngân hàng, lương hoặc hồ sơ phòng B. | [/hr/operations/employees](http://127.0.0.1:5197/hr/operations/employees) · [/organization](http://127.0.0.1:5197/organization) |
| `payreader@rbac.test` | Nhân sự | Nhóm A | Xem ngân hàng và thông tin đãi ngộ mẫu của nhóm A. Không xem giấy tờ định danh hoặc chỉnh sửa hồ sơ. | [/hr/operations/employees](http://127.0.0.1:5197/hr/operations/employees) |
| `scorereviewer@rbac.test` | Điểm công việc | Shop A | Xem tổng hợp, chi tiết và điều chỉnh điểm A. Không hủy điểm hoặc mở điểm của B. | [/portal/work-scores](http://127.0.0.1:5197/portal/work-scores) |
| `communicator@rbac.test` | Trò chuyện | Hội thoại tham gia | Tạo hội thoại, đọc và gửi tin nhắn, đánh dấu tất cả thông báo của mình. Không đọc hội thoại riêng ngoài nhóm hoặc đánh dấu riêng lẻ. | [/portal/chat](http://127.0.0.1:5197/portal/chat) |
| `splitcare@rbac.test` | Chăm sóc khách | Shop A + B | A thấy danh tính và được ghi chú. B thấy doanh thu và được đổi trạng thái. Khách chung A+B bị ẩn cả hai nhóm trường. Không cộng dồn quyền giữa shop. | [/portal/customers](http://127.0.0.1:5197/portal/customers) |

### Kiểm tra chéo ngày 17/12/2026

- 28 tài khoản giới hạn gồm 26 tài khoản mới cùng CS và viewer. Mỗi tài khoản được gọi cùng 30 API GET với kết quả mong đợi được định trước theo vai trò. Trong 840 cặp kiểm tra, 51 phản hồi 200 và 789 phản hồi 403 khớp kỳ vọng. Không đưa SUPER_ADMIN vào mẫu.
- Từng tài khoản mới đã đăng nhập qua Chrome, vào màn hình nghiệp vụ rồi thử mở trực tiếp một trang bị chặn. Trang bị chặn hiển thị Access Denied và không gọi API dữ liệu chính của trang.
- Có kiểm tra riêng cho quyền ghi, lọc theo shop, ẩn trường, CSV và hội thoại riêng. Các ca này không nằm trong 840 cặp GET. Kiểm tra trang không bao phủ mọi nút hoặc mọi trạng thái nghiệp vụ.
- Trên máy thử, thư mục `%LOCALAPPDATA%/LNG-RBAC-1217` chứa `RBAC.html` để tra theo tài khoản hoặc API, `cross-module.csv` và `finance-admin-results.csv` để đối chiếu từng ca. Đây là kết quả tại thời điểm chạy. Sau khi sửa quyền thủ công, các kết quả có thể khác.
- Dữ liệu mẫu đã có một task thiết kế đang làm, ghi chú khách hàng, điểm đã điều chỉnh, tin nhắn nội bộ và chỉ tiêu tháng. Không gửi lệnh tới extension thật, nhà cung cấp hoặc dịch vụ vận chuyển.

## Cách hoạt động

- BE bật bằng `ACTION_RBAC_ENABLED=true`. Mặc định tắt. FE dùng cờ `actionRbac` từ login và `/api/auth/me`. Khi đổi chế độ hãy khởi động lại BE và đăng nhập lại FE.
- [Bảng quyền](routes.csv) liệt kê 655 tổ hợp method và path. 618 dòng dùng xác thực, gồm cả alias. Kiểm tra chi tiết sức khỏe hệ thống yêu cầu thêm `SYSTEM:READ_HEALTH`. Probe công khai chỉ trả trạng thái tối thiểu trong chế độ mới.
- [Policy](../../../src/modules/auth/constants/actionRoutes.js) khai báo quyền cơ sở. Dấu `+` yêu cầu đồng thời trong cùng phạm vi, có tính quyền global. Dấu `|` diễn tả các nhánh. [Middleware](../../../src/modules/auth/middlewares/actionPolicy.js) kiểm tra thêm theo dữ liệu gửi lên. Các quyền tương thích của dịch vụ cũ chỉ tồn tại trong xử lý request đó.
- Tạo đơn từ nguồn nhập, tạo đơn thay thế, hủy mặt hàng và sửa từng trường có quyền riêng theo API hiện có. Ví dụ `ORDERS:REPLACE_ORDER`, `ORDERS:CANCEL_ITEM`, `ORDERS:UPDATE_ADDRESS`, `ORDERS:UPDATE_QUANTITY` và `ORDERS:UPDATE_CS_NOTE`. Không có API xóa cứng đơn. Quyền cũ `ORDERS:WRITE` không cấp các thao tác này.
- Trong chế độ mới API đọc lại assignment ở mỗi request, bỏ qua cache Redis của quyền. FE cập nhật khi quay lại cửa sổ và khi nhận 403, không tự gửi lại thao tác ghi. Một số màn hình phụ còn phụ thuộc quyền tra cứu, trạng thái bản ghi hoặc thành viên nhóm. BE đưa ra quyết định cuối cùng.
- Cấp quyền thay người khác cần các quyền quản trị thích hợp. Với người ngoài SUPER_ADMIN, cấu hình `ACTION_RBAC_DELEGABLE` là danh sách mã phân tách bằng dấu phẩy, mặc định rỗng. Chỉ được cấp quyền mình có trong phạm vi đích. Không cấp lại các quyền quản trị nhạy cảm. SUPER_ADMIN global vẫn giữ ngoại lệ hiện hữu.
- Token extension cần đúng shop và mục đích. Token cũ thiếu mục đích sẽ bị từ chối khi bật cờ. Tạo lại token cần thiết trước khi chuyển môi trường.
- Snapshot tài chính cần cả `FINANCE_SNAPSHOTS:READ_COST` và `FINANCE_SNAPSHOTS:READ_PROFIT` để thấy lợi nhuận do đã có doanh thu. Báo cáo có lợi nhuận cần `REPORTS:READ_PROFIT` trên mọi phạm vi đóng góp. Xuất CSV báo cáo cần thêm `REPORTS:EXPORT` và quyền đọc phần tương ứng.

## Khởi động lại nếu đã dừng

Các lệnh dưới đây dành cho replica set thử đã khởi tạo trên máy này. Chạy từng khối trong cửa sổ PowerShell riêng. Nếu MongoDB còn chạy thì bỏ qua bước đầu. Không trỏ ứng dụng thử vào database dùng chung.

```powershell
$lab = "$env:LOCALAPPDATA/LNG-RBAC-1217"
& "$HOME/.cache/mongodb-binaries/mongod-x64-win32-7.0.24.exe" --bind_ip 127.0.0.1 --port 27019 --dbpath "$lab/data" --logpath "$lab/mongo.log" --logappend --replSet rbacPilot --wiredTigerCacheSizeGB 0.3
```

Trong thư mục `lng-web-be` chạy API HTTP với dữ liệu thử đã có sẵn.

```powershell
$env:APP_ENV = 'test'
$env:NODE_ENV = 'test'
$env:MONGODB_URI = 'mongodb://127.0.0.1:27019/lng_rbac_pilot_1217?replicaSet=rbacPilot'
$env:TEST_DB_NAME = 'lng_rbac_pilot_1217'
$env:REDIS_ENABLED = 'false'
$env:BACKGROUND_JOBS_ENABLED = 'false'
$env:OUTBOUND_MODE = 'blocked'
$env:ACTION_RBAC_ENABLED = 'true'
$env:CORS_ORIGIN = 'http://127.0.0.1:5197'
$env:JWT_ACCESS_SECRET = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
node -e "const app=require('./src/app')(); require('./src/config/database').connectDatabase().then(db=>{if(db.name!=='lng_rbac_pilot_1217') throw Error('Unexpected database'); app.listen(3017,'127.0.0.1')})"
```

Trong thư mục `lng-web-fe` chạy Vite.

```powershell
$env:VITE_API_BASE_URL = 'http://127.0.0.1:3017'
npm run dev -- --host 127.0.0.1 --mode localdev --port 5197 --strictPort
```

## Phạm vi áp dụng

`npm run rbac:actions` kiểm kê danh mục trên database đã cấu hình. Muốn thêm mã còn thiếu cần kiểm tra tên database, đặt `ACTION_RBAC_TARGET_DB` trùng với tên đã xác minh và dùng `-- --apply`. Script chỉ thêm mã, giữ nguyên role và assignment. Cần lập bảng chuyển đổi role thực tế và thử với từng nhóm trước khi bật ở môi trường dùng chung. Có thể quay lại cơ chế cũ bằng cách tắt cờ và khởi động lại.

Bản thử chỉ chạy HTTP và FE. Chưa thử đồng bộ realtime qua Redis, worker, dịch vụ ngoài hoặc dữ liệu thật. Những mô tả về quy trình triển khai, audit đặc biệt cho SUPER_ADMIN và chuyển đổi toàn bộ role trong tài liệu thiết kế là công việc trước khi phát hành.
