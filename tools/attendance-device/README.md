# Đồng bộ máy chấm công vào LNG Web

Worker chạy trên Windows cùng mạng máy chấm công. Backend lưu lịch, yêu cầu thủ công và trạng thái; worker kiểm tra yêu cầu mỗi phút nhưng chỉ đọc máy khi đến lịch hoặc có yêu cầu. Khoảng ngày thủ công chỉ lấy được các lượt vẫn còn trên thiết bị. Dữ liệu vân tay/khuôn mặt không được gửi.

## Chuẩn bị backend

- Triển khai backend và FE cùng revision tương ứng. Đặt `DEVICE_ATTENDANCE_TOKEN` ở backend thành chuỗi bí mật ngẫu nhiên ít nhất 32 ký tự, ví dụ `python -c "import secrets; print(secrets.token_urlsafe(48))"`. Dùng cùng token trên worker; không commit hoặc chia sẻ công khai.
- Kiểm tra và tắt nguồn SQL cũ nếu đang đồng bộ trùng dữ liệu. Mã máy `2508` được ghép vào employee code `J2508`; nhân viên cần có ca làm hợp lệ.
- Lịch mặc định tắt. Trong HR → Chấm công, người có quyền `HR_INTEGRATIONS:MANAGE` hoặc `HR_ATTENDANCE:MANAGE` cấu hình giờ Việt Nam và bật lịch khi sẵn sàng.

## Cài worker trên Windows

1. Chép `tools/attendance-device` lên máy cùng mạng máy chấm công. Tạo venv bằng `py -m venv .venv`, rồi chạy `.\.venv\Scripts\python.exe -m pip install pyzk==0.9`.
2. Copy `config.example.json` thành `config.json`, điền địa chỉ gốc HTTPS API và token. Giới hạn quyền đọc config cho tài khoản chạy task và quản trị viên. Không mở cổng thiết bị 4370 ra Internet.
3. Tạo Windows Task Scheduler task: action `cmd.exe`, arguments `/c ""C:\duong-dan-den-worker\run-worker.cmd""`, Start in là thư mục worker; không khởi chạy instance mới nếu instance trước đang chạy. Đặt trigger at startup và lặp mỗi phút liên tục. Log nằm trong `worker.log`.
4. Từ UI, chọn khoảng ngày và bấm đồng bộ. Khi offline yêu cầu được lưu; worker nhận khi kết nối lại. Nếu lỗi, worker thử lại sau 15 phút; có thể hủy yêu cầu đang chờ. Xem trạng thái và mã nhân viên lỗi trên UI.
5. Bật lịch và chọn giờ. Lần tự động đầu lấy từ 09/12/2026 đến ngày đến hạn; các lần tiếp theo bao gồm ngày đã chạy trước để nhận lượt quẹt sau giờ đồng bộ. Nếu máy ngừng nhiều ngày, worker kéo bù khoảng còn thiếu khi hoạt động lại.
6. Thử ngoài giờ chấm công, đối chiếu với Wise Eye và HR, rồi kiểm tra Wise Eye vẫn hoạt động bình thường. Trước khi thử với dev, xác nhận dev không trỏ vào dữ liệu production hoặc chỉ dùng dữ liệu được phép thử.

Worker không xóa hoặc sửa dữ liệu trên thiết bị. Nếu thiết bị xóa log trước lần gửi thành công, worker không thể khôi phục log đó. Các bản công đã được sửa tay được giữ nguyên. API dùng HTTPS và token riêng, UTC+07:00 cho giờ thiết bị và lịch chạy.
