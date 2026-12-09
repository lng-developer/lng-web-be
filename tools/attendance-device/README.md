# Đồng bộ máy chấm công vào LNG Web

Worker chạy ở máy Windows cùng mạng máy chấm công. Nó đọc các lượt quẹt từ 09/12/2026, chuyển thời gian từ UTC+07:00 sang UTC, gửi HTTPS vào HR import và không đọc vân tay/khuôn mặt. Lượt trước 22:00 được gửi sau lần chạy 22:00; lượt sau đó sẽ được đọc lại ở lần chạy kế tiếp.

## Chuẩn bị backend

- Triển khai revision có API `/api/hr/integrations/sql-attendance/device-punches`. Đặt biến môi trường `DEVICE_ATTENDANCE_TOKEN` thành chuỗi ngẫu nhiên bí mật ít nhất 32 ký tự. Ví dụ tạo bằng `python -c "import secrets; print(secrets.token_urlsafe(48))"`. Cấu hình cùng token cho worker; không ghi token vào git hoặc gửi trong chat.
- Kiểm tra/tắt nguồn SQL cũ nếu nó đồng bộ trùng dữ liệu. HR ghép mã máy `2508` với employee code `J2508` và cần cấu hình ca làm hợp lệ. Lượt không khớp nhân viên hoặc ca khiến batch báo lỗi; worker thử lại thay vì ghi nhận thành công.

## Cài trên Windows

1. Chép thư mục `tools/attendance-device` lên máy cùng mạng với máy chấm công; mở PowerShell tại thư mục đó. Chạy `py -m venv .venv` rồi `.\.venv\Scripts\python.exe -m pip install pyzk==0.9`.
2. Copy `config.example.json` thành `config.json`, điền địa chỉ gốc HTTPS API và token. Giới hạn quyền đọc file config cho tài khoản chạy task và quản trị viên. Chỉ sửa IP/cổng/mật mã thiết bị nếu cấu hình máy khác.
3. Trong Task Scheduler tạo task chạy `cmd.exe` với arguments `/c ""C:\duong-dan-den-worker\run-worker.cmd""` và Start in là thư mục worker. Chọn không chạy instance mới khi instance trước còn hoạt động.
4. Tạo trigger daily lúc 22:00, lặp mỗi 15 phút trong 24 giờ; thêm trigger at startup cũng lặp mỗi 15 phút trong 24 giờ. Worker chỉ thực sự gửi một lần cho kỳ 22:00 gần nhất đã hoàn thành; các lần lặp dùng để thử lại khi thất bại. Sau khi máy bật lại, worker chạy bù nếu kỳ trước chưa thành công. Đồng hồ Windows phải đúng.
5. Xem `worker.log`, kiểm tra kết quả ở HR và đối chiếu với Wise Eye. Lần thử đầu nên ngoài giờ chấm công; kiểm tra hoạt động Wise Eye sau khi thử và kiểm tra thêm lượt quẹt sau 22:00 ở kỳ tiếp theo.

Worker đọc lại log trên thiết bị, không xóa hoặc ghi thay đổi thiết bị. Nếu thiết bị xóa log trước lần gửi thành công, worker không thể khôi phục các log đó. Không mở cổng 4370 ra Internet. API yêu cầu HTTPS và token riêng.
