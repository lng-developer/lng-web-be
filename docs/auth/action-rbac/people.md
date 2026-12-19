# Nhân sự, tổ chức và các dịch vụ nội bộ

Đây là đề xuất từ mã backend tại `34393df4`. Cột hiện tại mô tả điều kiện vào route, có thể còn kiểm tra trong service. Chưa đối chiếu dữ liệu gán quyền, cấu hình triển khai hay hành vi thực tế. Mỗi mã đích là một quyền độc lập. Ký hiệu `X:{A,B}` viết gọn hai mã `X:A` và `X:B`. Khi ghi “kèm” thì phải thỏa cả hai điều kiện trên cùng đối tượng. “Của tôi” luôn lấy tài khoản từ phiên, không tạo scope mới.

**Điểm cần sửa trước khi chuyển quyền** — `src/modules/auth/middlewares/authorization.js:117–197` cho thấy `authorizeAnyGlobalPermission` nhận cả các scope đang hiệu lực khác team. Một quyền theo phòng ban có thể qua bước này, còn quyền team có thể bị chặn dù service hỗ trợ team. Phải kiểm tra quyền global thực sự cho cấu hình dùng chung và kiểm tra scope cụ thể cho từng hồ sơ. Không đổi đồng loạt middleware mà bỏ qua service.

## hr

Nguồn là `src/modules/hr/routes/index.js:25–294` và `src/modules/hr/constants/hr.constants.js:23–33,82–103`. Số dòng ở bảng trỏ vào file route. Trong **cột hiện tại** các tài nguyên viết gọn bỏ tiền tố `HR_`, trừ DESIGN và PRODUCTION. Tuyến health chỉ cần trả trạng thái tối thiểu.

| Dòng và thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| 111–112, 294 • workspace cá nhân, nhóm và dashboard | Đăng nhập, một trong các quyền thời gian làm việc, hoặc EMPLOYEES:READ/WRITE tùy màn hình | Workspace chỉ tổng hợp phần đã có quyền đọc bên dưới. Lịch cá nhân dùng `HR_SCHEDULE:READ_SELF`. `HR_DASHBOARD:READ` cho số liệu tổng hợp theo phạm vi được phép. |
| 114–119, 159–164, 178–183 • danh bạ, ảnh và hồ sơ chi tiết | EMPLOYEES:READ/WRITE, danh bạ nhận thêm lịch và chấm công, ảnh nhận cả DESIGN/PRODUCTION | `HR_EMPLOYEES:{LIST,READ_AVATAR,READ}` theo phòng/nhóm. LIST chỉ trả trường cần chọn nhân viên. |
| 120–137, 148–153, 171–177, 184–195 • cấp tài khoản, vai trò có thể gán, CRUD hồ sơ | EMPLOYEES:WRITE | `HR_STAFF:{PROVISION,LIST_ASSIGNABLE_ROLES}`, `HR_EMPLOYEES:{CREATE,UPDATE,UPLOAD_AVATAR,DELETE,RESTORE,LIST_DELETED}`. PROVISION kèm `HR_EMPLOYEES:CREATE`, `ACCOUNTS:CREATE`, `ACCESS_ASSIGNMENTS:GRANT`. Kiểm tra từng vai trò qua Auth và quyền ghi từng nhóm trường. |
| 138–147, 154–158, 165–170 • hồ sơ, thông tin cá nhân, ảnh của tôi | Đăng nhập | `HR_EMPLOYEES:{READ_SELF,UPDATE_PERSONAL_SELF,READ_AVATAR_SELF,UPLOAD_AVATAR_SELF}`. Giới hạn trường được tự sửa. |
| 132–137, 178–195 • trường nhạy cảm trong hồ sơ | COMPENSATION:READ/WRITE ở service | Tách `HR_IDENTITY:{READ,UPDATE}` cho giấy tờ, thuế, BHXH, `HR_BANK:{READ,UPDATE}` cho ngân hàng, `HR_COMPENSATION:{READ,UPDATE}` cho lương và phụ cấp. Kèm quyền hồ sơ theo thao tác. |
| 197–211 • địa điểm, ca, phân ca, ngoại lệ lịch | SCHEDULE:READ/WRITE | `HR_LOCATIONS:{READ,CREATE,UPDATE}`, `HR_SHIFTS:{READ,CREATE,UPDATE}` với ghi global. `HR_SHIFT_ASSIGNMENTS:{READ,CREATE,UPDATE}`, `HR_CALENDAR_OVERRIDES:{READ,CREATE,UPDATE}` theo đối tượng áp dụng. |
| 213–222 • ngày nghỉ, mẫu, khoảng ngày, kiểm tra, tổng hợp, nhập hàng loạt | CALENDAR:READ/WRITE | `HR_HOLIDAYS:{READ,CREATE,UPDATE,DELETE,IMPORT}`. Quyền đọc dùng chung cho các cách tra cứu cùng dữ liệu. Kiểm tra từng phạm vi đích khi nhập. |
| 224–230 • lịch thứ Bảy, ma trận, tạo tự động và xóa cả nhóm | CALENDAR:READ/WRITE hoặc SATURDAY_ROTATION:WRITE | `HR_SATURDAY_ROTATION:{READ,CREATE,GENERATE,UPDATE,DELETE,DELETE_TEAM}` theo nhóm. |
| 232–239 • chấm công, ma trận tháng, vào/ra, nhập tay, sửa và xóa | Đăng nhập cho me, ATTENDANCE:READ/WRITE/MANAGE | `HR_ATTENDANCE:{READ_SELF,CHECK_IN,CHECK_OUT}` cho bản thân. `HR_ATTENDANCE:{READ,CREATE_MANUAL,ADJUST,DELETE}` theo nhân viên. |
| 241–248 • số dư phép, đặt, điều chỉnh, cộng dồn, đặt lại, chuyển năm | Đăng nhập cho me, LEAVE:READ/APPROVE | `HR_LEAVE_BALANCES:{READ_SELF,READ,SET,ADJUST,ACCRUE,RESET,CARRY_OVER}`. Kiểm tra toàn bộ danh sách trước khi ghi, kể cả khi bỏ trống danh sách. |
| 250–259 • đơn phép | Đăng nhập cho me, LEAVE:READ/WRITE/APPROVE | `HR_LEAVE:{READ_SELF,PREVIEW_SELF,CREATE_SELF,UPDATE_SELF,ATTACH_SELF,CANCEL_SELF}` cho chủ đơn. `HR_LEAVE:{READ,APPROVE,REJECT,REFUND,CANCEL}` theo phạm vi đơn. Hủy đơn đã duyệt có hoàn phép phải kèm REFUND. |
| 261–267 • tăng ca | Đăng nhập cho me, OVERTIME:READ/WRITE/APPROVE | `HR_OVERTIME:{READ_SELF,CREATE_SELF,UPDATE_SELF,CANCEL_SELF}`, `HR_OVERTIME:{READ,APPROVE,REJECT}`. Giữ kiểm tra bước duyệt và không tự duyệt. |
| 269–278 • kỳ lương, kết quả, CSV, gửi email | Đăng nhập cho me, PAYROLL:READ gồm xuất, WRITE gồm chạy và gửi, FINALIZE, PAY | `HR_PAYROLL:{READ_SELF,LIST_RUNS,READ_RUN,LIST_RESULTS,READ_RESULT,EXPORT,RUN,FINALIZE,PAY,EMAIL}`. Chỉ quyền global được điều khiển cả kỳ toàn công ty. CSV lọc từng nhân viên theo quyền xuất. PAY chỉ đánh dấu đã trả. |
| 279–286 • cấu hình và điều chỉnh lương | PAYROLL:READ/WRITE | `HR_PAYROLL_SETTINGS:{READ,UPDATE}` global và `HR_PAYROLL_ADJUSTMENTS:{READ,CREATE,CREATE_BULK,UPDATE,CANCEL}` theo nhân viên. |
| 288–292 • thông báo HR | ANNOUNCEMENTS:READ/WRITE | `HR_ANNOUNCEMENTS:{READ,CREATE,UPDATE,PUBLISH,DELETE}`. Kiểm tra PUBLISH khi chuyển trạng thái, global nếu gửi toàn công ty. Người nhận có `HR_ANNOUNCEMENTS:READ_SELF` chỉ thấy tin đã phát cho mình. |

Ba luồng cần kiểm tra xuyên suốt khi triển khai

- `src/modules/hr/services/employeeProfile.service.js:31–38,104–110,185–190` gom nhiều trường vào một nhóm. `src/modules/hr/services/staffProvisioning.service.js:18–61` gọi Auth với assignments và ghi cả baseSalary. Kiểm thử người chỉ được tạo hồ sơ không cấp được tài khoản, không thay đổi lương qua bất kỳ đường ghi nào.
- `src/modules/hr/services/leave.service.js:570–647` kiểm tra từng nhân viên trong vòng lặp bằng LEAVE:APPROVE, mặc định lấy toàn bộ nhân viên đang hoạt động nếu danh sách rỗng. Kiểm thử người duyệt không đặt lại được số dư và lô lẫn hai phòng không để lại thay đổi từng phần.
- `src/modules/hr/services/payroll.service.js:90–105,316–340` xuất cả lương cơ bản và thực lĩnh. `src/modules/hr/services/workspace.service.js:74–139` lấy cả phiếu lương gần nhất cho cá nhân và gọi nhiều service cho nhóm. Kiểm thử người chỉ đọc lương không tải được CSV, người thiếu READ_SELF của lương không nhận latestPayroll, quyền xem phép nhóm A không mở phần phép nhóm B khi có quyền chấm công nhóm B.

## organization

Nguồn `src/modules/organization/routes/index.js:8–89` và `src/modules/organization/services/organization.service.js:111–136,172–205,463–530,583–586`. Tuyến health chỉ trả trạng thái.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Danh sách và chi tiết phòng, nhóm | AUTH:READ hoặc TEAMS:READ/WRITE | `DEPARTMENTS:{LIST,READ}`, `TEAMS:{LIST,READ}` lọc từng cấp. |
| Tạo, cập nhật phòng và nhóm | AUTH:WRITE | `DEPARTMENTS:{CREATE,UPDATE}` global, `TEAMS:{CREATE,UPDATE}` tại phòng quản lý. |
| Thành viên và ứng viên | Xem thành viên như xem nhóm, tìm ứng viên dùng AUTH:WRITE hoặc TEAMS:WRITE | `TEAM_MEMBERS:{LIST,LIST_CANDIDATES}`. Yêu cầu nhóm đích và chỉ trả dữ liệu tối thiểu của ứng viên đủ điều kiện. |
| Thêm, chuyển, đổi leader, gỡ thành viên | AUTH:WRITE hoặc TEAMS:WRITE tại route, service kiểm tra TEAMS:WRITE theo nhóm/phòng | `TEAM_MEMBERS:{ADD,REMOVE,ASSIGN_LEADER,REVOKE_LEADER}`. Chuyển nhóm cần REMOVE ở nguồn và ADD ở đích. Thay đổi leader cần kiểm tra vai trò cũ lẫn mới và quyền ủy quyền Auth. |

**Kiểm thử** — người được thêm thành viên vào A không được kéo người đang thuộc B sang A hay hạ quyền leader bằng cách thêm lại dưới dạng member. Từ chối phải giữ nguyên membership, hồ sơ HR và assignment.

## workScore

Nguồn `src/modules/workScore/routes/index.js:9–24`, `src/shared/utils/batchSearch.js:20–23` và `src/modules/workScore/services/workScore.service.js:189–203,237–319,341–350`.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Danh sách, chi tiết, tổng hợp | WORK_SCORES:READ/ADJUST hoặc DESIGN:WORK, PRODUCTION:SCALE_WORK/READ tại route. Service phân biệt bản thân, nhóm, shop | `WORK_SCORES:{READ_SELF,SUMMARIZE_SELF,READ,SUMMARIZE}`. Đồng nhất lọc GET và POST `/_search`, `/summary/_search`. |
| Đọc, cập nhật quy tắc | WORK_SCORES:ADJUST global tại service | `WORK_SCORE_RULES:{READ,UPDATE}` global. |
| Sửa, hủy điểm | WORK_SCORES:ADJUST | `WORK_SCORES:{OVERRIDE,VOID}` theo shop của dòng điểm, giữ kiểm tra phiên bản và lý do. |

**Kiểm thử** — người sửa điểm không được hủy điểm hoặc đổi công thức. Người chỉ xem điểm cá nhân không thể đổi workerId hay dùng summary để lấy điểm đồng nghiệp.

## chat

Nguồn `src/modules/chat/routes/index.js:7–14`, `src/modules/chat/constants/chat.constants.js:11–32`, `src/modules/chat/services/chat.service.js:45–60,79–150,174–175,222–236` và `src/realtime/chatSocket.js:80–156`.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Đếm chưa đọc, danh sách hội thoại, tìm người, trạng thái online | Đăng nhập, danh sách hội thoại theo tài khoản, socket tham gia presence | `CHAT:{LIST_CONVERSATIONS,LIST_PARTICIPANTS,READ_PRESENCE}`. Số chưa đọc dùng cùng bộ lọc với danh sách. |
| Tạo hội thoại, đọc, gửi, đánh dấu đã đọc | Service chấp nhận CHAT và một số quyền ORDERS, PRODUCTION, DESIGN cho shop. Không có shop thì canAccessShop trả true | `CHAT:{CREATE_CONVERSATION,READ_MESSAGES,SEND_MESSAGE,MARK_READ}`. Bắt buộc đúng thành viên và shop nếu gắn shop. Hội thoại gắn nghiệp vụ phải kiểm tra thêm quyền xem đối tượng liên kết. |

**Kiểm thử** — chỉ có quyền xử lý đơn không được gửi chat. Thu hồi quyền khi đang kết nối phải ngừng nhận cả sự kiện đẩy vào phòng tài khoản và phòng hội thoại. Kiểm tra cả join, typing, gửi và đánh dấu đọc. Không coi danh sách thành viên rỗng là quyền đọc tự do.

## notification

Nguồn `src/modules/notification/routes/index.js:8–11`, `src/modules/notification/services/notification.service.js:8–51` và `src/realtime/chatSocket.js:92–103`.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Hộp thư, đếm chưa đọc, sự kiện mới | Đăng nhập, lọc recipientAccountId | `NOTIFICATIONS:READ_SELF` theo người nhận, kể cả socket. Chỉ hiện dữ liệu nghiệp vụ còn được xem. |
| Đánh dấu một hoặc tất cả đã đọc | Đăng nhập, cập nhật theo người nhận | `NOTIFICATIONS:{MARK_READ_SELF,MARK_ALL_READ_SELF}`. Tạo thông báo là thao tác nội bộ. |

**Kiểm thử** — không đổi được recipient qua query, không đánh dấu được thông báo tài khoản khác, quyền đánh dấu một tin không cho đánh dấu cả hộp thư.

## system

Nguồn `src/modules/system/routes/index.js:11–28`, `src/modules/system/services/systemDashboard.service.js:5–20` và `src/modules/system/services/systemHealth.service.js:189–213`.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Health | Route không yêu cầu đăng nhập, service trả trạng thái hạ tầng, worker và queue | Công khai chỉ trạng thái tối thiểu. Chi tiết cần `SYSTEM:READ_HEALTH` global. |
| Dashboard | AUTH:READ hoặc AUDIT:READ global, service tách từng phần | `SYSTEM:READ_ACCOUNT_COUNTS`, `SYSTEM:READ_HEALTH`, `AUDIT:READ` cho từng phần tương ứng. Chỉ trả phần được phép. |
| Logs | AUDIT:READ global | `SYSTEM:READ_LOGS` global, lọc thông tin nhạy cảm. |

**Kiểm thử** — người xem sự kiện không được đọc log hoặc số liệu hạ tầng qua bất kỳ đường nào, kể cả health.

## audit

Nguồn `src/modules/audit/routes/index.js:7–17` và `src/modules/audit/services/auditEvent.service.js:14–30,46–51,64–93`. Health chỉ trả trạng thái.

| Thao tác | Hiện tại | Quyền đích và phạm vi |
|---|---|---|
| Danh sách, chi tiết, xuất sự kiện | AUDIT:READ theo scope, CSV dùng lại danh sách và có email, IP | `AUDIT:{READ,READ_DETAIL,EXPORT,READ_PERSONAL_DATA}`. CSV phải lọc theo quyền xuất. Chỉ hiện email và IP khi được phép xem dữ liệu cá nhân trên cùng sự kiện. |
| Snapshot chỉ mục Mongo | AUDIT:READ global | `SYSTEM:READ_INDEX_USAGE` global. |

**Kiểm thử** — READ ở A và EXPORT ở B không cho xuất A. Không có quyền dữ liệu cá nhân thì cả CSV, dashboard và chi tiết đều phải che trường. Tài khoản chỉ đọc audit không được xem snapshot.
