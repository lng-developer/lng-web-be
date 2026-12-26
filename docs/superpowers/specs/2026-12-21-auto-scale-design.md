# Auto Scale cho đơn Amazon chỉ có chữ

Bản thiết kế để review · 21/12/2026 · [Kế hoạch kiểm chứng](../plans/2026-12-21-auto-scale.md)

Mục tiêu là giảm số lần designer phải gõ lại tên và căn chữ trên mẫu bán lặp lại. Designer chuẩn bị bố cục một lần, hệ thống dựng một PNG theo từng dòng hàng và QC quyết định file nào đạt. Người dùng đã chọn **Canvas trên Node.js + Sharp**. Các ngưỡng, cấu trúc template và quy trình thử dưới đây là đề xuất.

## Căn cứ chọn phạm vi

Khảo sát Phase 0 cho thấy một trường chữ vẫn có thể đi kèm nhiều lựa chọn tác động đến hình in. Đơn vị render là dòng hàng. Một dòng có thể có nhiều sản phẩm giống nhau. Dùng báo cáo nội bộ để xếp hạng, giữ mã listing, sản lượng, nội dung đơn và dữ liệu QC ngoài Git.

| Mã mẫu nội bộ | Vấn đề cần kiểm chứng |
| --- | --- |
| T01 | Số chữ, màu, kích thước và hiệu ứng chữ 3D |
| T02 | Màu, chất liệu, kiểu in và số mặt |
| T03 | So khớp từng biến thể có bố cục tương đồng |
| T04 | Kiểu thiết kế và vị trí in |
| T05 | Kiểm tra lại hình học dù cùng nhóm với T01 |

Đối chiếu mã mẫu theo thứ tự năm ASIN ưu tiên trong báo cáo Phase 0. Khi lấy mẫu mới, xếp theo số dòng có đúng một trường text, không có ảnh, đã qua QC và khớp tài nguyên PSD hiện tại. Xếp lại theo 7 ngày đủ gần nhất trước khi đề nghị pilot. Trạng thái READY của Media không chứng minh layer có thể sửa. Chỉ đo mức tự động hóa sau khi kiểm tra font, tùy chọn, file và kết quả QC.

## Các hướng đã cân nhắc

- **Canvas + Sharp, đã chọn.** Canvas đo và vẽ chữ. Sharp ghép nền, chữ và lớp phủ rồi xuất PNG. Chi phí chính là chuẩn bị template và tái tạo kiểu chữ trên server. Đề xuất dùng `@napi-rs/canvas` trong công cụ Node riêng, kiểm chứng cài đặt trên Linux trước khi đưa vào runtime.
- **Photoshop Worker.** Có lợi với hiệu ứng đặc thù của PSD, thêm máy Windows, quản lý font và phụ thuộc vận hành. Chưa đưa vào phạm vi.
- **Hai engine.** Tăng phạm vi bao phủ nhưng phải kiểm soát hai bộ kết quả. Hoãn cho tới khi đo được phần việc Canvas chưa xử lý được.

## Phase 1A · So sánh ngoại tuyến

Dùng bản sao đã được phép của PSD, font đủ quyền sử dụng, dữ liệu customization và PNG chuẩn do designer duyệt. Chỉ dùng fixture tổng hợp trong Git. File khách hàng và font thật nằm trong thư mục cục bộ hạn chế truy cập ngoài repo. Công cụ không có kết nối DB, URL từ người dùng, upload, hàng đợi hay quyền thay đổi đơn. Chỉ lưu số liệu tổng hợp khi kết thúc review và xóa bản làm việc theo chính sách lưu trữ của nhóm.

1. Kiểm kê cả năm mẫu. Designer xuất PNG nền và lớp phủ trong suốt, cùng kích thước với file in, bỏ chữ mẫu. Có thể dùng lớp trong suốt hoàn toàn. Ghi vùng chữ an toàn, thứ tự lớp, font chính xác, màu và từng tổ hợp option đã duyệt. Nếu chữ biến dạng, hiệu ứng 3D hoặc nhiều mặt chưa tái tạo được thì ghi lý do và chuyển sang mẫu tiếp theo.
2. Chạy trước một cấu hình của T01. Nếu không phù hợp, thử tiếp T02 rồi theo bảng. Không mặc định hai ASIN dùng chung cấu hình. Mỗi cấu hình tạo đúng một PNG. Số lượng lớn hơn một chỉ được dùng lại file khi từng bản in giống nhau.
3. Đối chiếu từng ảnh với file QC đã duyệt của cùng nội dung, lựa chọn và phiên bản. Nếu thiếu cặp đối chứng, ghi riêng. Không coi thiếu file là kết quả đạt.

### Hợp đồng đầu vào

Mỗi thư mục mẫu có một phiên bản bất biến. Manifest JSON minh họa dưới đây dùng dữ liệu giả, tọa độ pixel từ góc trên trái. Kích thước và mật độ thật lấy theo yêu cầu in từng mẫu.

```json
{
  "asin": "B000000001", "version": "v1", "field": "Custom Name",
  "width": 1200, "height": 1500, "dpi": 300,
  "box": { "x": 150, "y": 600, "width": 900, "height": 200 },
  "font": "name.ttf", "minPx": 32, "maxPx": 120,
  "background": "base.png", "overlay": "front.png",
  "variants": [{ "match": { "Color": "Red", "Gift box": "No" }, "fill": "#BC2525" }]
}
```

- Mỗi case có `id` vô danh, `asin`, `version`, `identicalCopies` kiểu boolean và `customerInputs` gồm `texts`, `options`, `images`. Hai mảng đầu chứa cặp `label` và `value` kiểu chuỗi. Chỉ nhận dữ liệu đã parse xong, không cần review. Khi trích xuất, kiểm tra đúng order item, không có ảnh tải lỗi, rồi ghi `parsed: true` và `needsReview: false` ở case. Thiếu bằng chứng thì bỏ qua và ghi số lượng.
- So sánh chính xác nhãn và giá trị, không phụ thuộc thứ tự option. Bao gồm cả lựa chọn không ảnh hưởng hình vẽ. Mỗi tổ hợp phải khớp duy nhất một variant. Không đoán lựa chọn lạ, không bỏ qua nhãn trùng. Phiên bản mới khi đổi dữ liệu mẫu, font hoặc mapping.
- Một trường chữ bắt buộc, giữ nguyên giá trị kể cả chữ hoa và số 0 đầu. Trong pilot, chuyển manual nếu chỉ có khoảng trắng, xuống dòng, trên 24 Unicode code point, có một trong các dấu `, ; & | +`, có trường ảnh dù chưa gắn asset, nhiều trường hoặc nhiều bản khác nội dung. Giới hạn này là bộ lọc thử, độc lập với phép đo độ rộng.
- Chỉ đọc file cục bộ theo tên đơn trong thư mục mẫu, kiểm tra đường dẫn thực và chặn symlink thoát thư mục. PNG đầu vào sRGB, không quá 32 triệu pixel mỗi ảnh, đúng kích thước manifest. Chỉ nhận số nguyên dương cho kích thước, DPI, cỡ chữ, giới hạn cỡ chữ tối đa 512 px. Hộp chữ phải nằm trọn trong trang. Designer xác nhận từng ký tự hợp lệ bằng bảng glyph của font gốc và ghi mã SHA-256 của font cùng danh sách ký tự cho phép vào `font-proof.json` riêng cho phiên bản. Kiểm tra font đúng file, đúng glyph, không cho phép thay font ngầm. Khi chưa chứng minh được hỗ trợ ký tự thì chuyển manual.

### Tạo và kiểm tra file

Chạy tuần tự trong tiến trình riêng cho từng phiên bản mẫu. Khóa phiên bản Node, thư viện và font trong báo cáo. Dùng Canvas đo biên mực thật ở từng cỡ nguyên từ lớn xuống nhỏ. Căn giữa theo biên mực trên cả hai trục, kể cả phần nhô trái và dấu phía trên. Kiểm tra lại vùng alpha của lớp chữ trước khi ghép. Không cắt, kéo giãn, tự sửa tên hoặc giảm dưới mức tối thiểu.

Sharp ghép theo thứ tự nền → chữ → lớp phủ, giữ alpha và xuất đúng chiều pixel, sRGB, DPI. Đọc lại PNG và đối chiếu kích thước, kênh alpha, mật độ và pixel. Tạo ảnh sai khác để QC tìm vùng lệch. Khác biệt khử răng cưa vẫn cần người đánh giá. Nếu lớp phủ che chữ thì QC phải từ chối. Chạy lại cùng đầu vào trên cùng môi trường phải cho pixel giải mã giống nhau.

Kết quả từng case là `REVIEW` khi đã tạo được bản so sánh hoặc `MANUAL` kèm mã lý do. Không xuất bản in cho case lỗi. Không log nội dung text, tên file thật, ID đơn hay URL. Lỗi cấu hình mẫu dừng riêng phiên bản đó. Lỗi từng đơn không dừng các case còn lại.

### Quyết định tiếp tục

- Ghi số đầu vào, số loại trừ theo lý do, số có đối chứng, số render thành công, số được QC chấp nhận ngay, thời gian xử lý và bộ nhớ đỉnh. Mẫu số cho tỷ lệ QC là toàn bộ cặp hợp lệ khác nhau đã chọn trước lần chạy, kể cả lỗi render, chuyển manual hoặc chưa được duyệt. Ví dụ 15 đạt và 5 chuyển manual tính 15/20 = 75%. Báo riêng tỷ lệ bao phủ trên tổng case ứng viên để tránh chỉ tính file thành công.
- Đề xuất tối thiểu 20 cặp đối chứng khác nhau mỗi phiên bản được chọn, gồm tên dài/ngắn và mọi variant dự định bật. Mỗi variant phải có ít nhất một cặp. Thêm ca tổng hợp cho dấu, tên rộng, glyph thiếu và tràn. Phân biệt cặp bằng ASIN, phiên bản, nhãn, nguyên văn text và toàn bộ lựa chọn đã sắp theo nhãn. Cặp trùng chỉ tính một lần. Chỉ dùng file lịch sử khớp phiên bản, kích thước và DPI cho mốc này. Mẫu tổng hợp hoặc dựng lại chỉ dùng để chẩn đoán. Nếu thiếu đối chứng thì giữ manual.
- Chỉ đề nghị pilot khi QC đạt ngay từ 95% trở lên, không có sai tên, sai option, mất chữ, sai kích thước hoặc sai mặt trong các file đã dựng. Thiếu dữ liệu hoặc vi phạm điều kiện thì giữ manual, sửa mẫu và kiểm tra lại bằng phiên bản mới. Nếu cả năm mẫu đều không đạt thì dừng mở rộng, báo nguyên nhân.
- So sánh thời gian designer trực tiếp thao tác và review trên cùng bộ mẫu, cộng chi phí setup. Lịch sử assign tới QC có thời gian chờ. Dùng đồng hồ đo riêng khi thử.

## Sau Phase 1A · Đích tích hợp cần review riêng

```text
Input đã parse + template đã duyệt → kiểm tra từng order item
  Không phù hợp → Scale thủ công
  Phù hợp → BullMQ → Canvas → Sharp → bản đề xuất → designer → QC
  Lỗi hoặc bị trả → designer xử lý theo luồng hiện tại
```

- **Design / Catalog** quản lý phiên bản, duyệt cấu hình và ánh xạ listing, variant, shop. Designer xem trước bằng dữ liệu mẫu, bật hoặc tắt từng phiên bản. Không sửa PSD gốc.
- **Customization** cung cấp dữ liệu qua public port. [Parser Amazon](../../../src/modules/customization/services/customizationZipInspect.service.js) đã tách text, options và ảnh. Không parse lại ZIP ở Production.
- **Production** là chủ task. [DTO Scale](../../../src/modules/production/dtos/productionTask.dto.js) đang lọc CUSTOMER_IMAGE và yêu cầu input asset. Cần mô hình đầu ra text riêng có thể yêu cầu file khi không có ảnh. Đồng bộ [buildFileChecks, requiresScaledOutput, submitScaleForQc](../../../src/modules/production/services/productionTask.service.js), schema, DTO, điểm KPI và recheck. Không tạo ảnh giả hoặc bỏ chặn QC cho đơn còn thiếu file.
- **Media** giữ bản đề xuất tách khỏi file thủ công. Khóa job theo task, vị trí in, phiên bản template và dấu vết đầu vào. Kiểm tra lại trạng thái và phiên bản trước khi gắn file bằng cập nhật có điều kiện. Đơn hủy, đổi dữ liệu, có file mới, đã submit QC hoặc đã chuyển vendor không được ghi đè. Retry hữu hạn cho lỗi hạ tầng. Lỗi dữ liệu đi thẳng về manual.
- **Portal** cho xem nội dung, bản render, cảnh báo và thao tác nhận file hoặc chuyển manual theo quyền shop hiện có. QC vẫn duyệt 100%. Lưu nguồn tự động, người sửa, người duyệt riêng. Tắt theo mẫu sẽ ngừng cả job đang chờ và chặn nhận kết quả cũ. Giữ nguyên các file đã được duyệt và luồng vendor.
- **Mở rộng** sau khi kiểm chứng một trường mới xét nhiều text, font, màu và ẩn hiện layer. Tiếp theo là áo nhiều vị trí, sau cùng mới xử lý ảnh khách. Chưa triển khai Portal, thay đổi schema, chấm điểm, gọi vendor hoặc tự duyệt QC trong Phase 1A.
