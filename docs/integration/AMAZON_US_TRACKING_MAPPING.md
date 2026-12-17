# Mapping tracking cho Amazon US

Đối chiếu ngày 13/12/2026 cho đơn do người bán tự gửi qua Seller Central US. Mục tiêu là kiểm tra dữ liệu trước khi xuất TSV hoặc tạo batch. Một file qua kiểm tra local vẫn cần Amazon xử lý. [Amazon theo dõi VTR](https://sellercentral.amazon.com/help/hub/reference/external/201817070?locale=en-US) dựa trên hãng, mã vận đơn và sự kiện quét thực tế.

## 19 cột của file Portal

[Hướng dẫn upload của Amazon US](https://sellercentral.amazon.com/help/hub/reference/external/G641?ots=1) quy định ba cột luôn bắt buộc là mã đơn, ngày gửi và mã hãng. Các yêu cầu có điều kiện phụ thuộc vào cách tách đơn, hãng, sản phẩm và kho. Bảng dưới mô tả file hiện tại của Portal.

| Vị trí | Cột | Quy tắc |
|---|---|---|
| 1 | `order-id` | Mã đơn Amazon gốc dạng 3-7-7. Với đơn thay thế, dùng định danh marketplace của đơn gốc. |
| 2 | `order-item-id` | Mã dòng hàng Amazon khi xác nhận theo dòng, khác ASIN và SKU. |
| 3 | `quantity` | Số lượng bán trên Amazon của dòng hàng, số nguyên dương. Khi gửi từng phần, khai đúng số lượng tương ứng. |
| 4 | `ship-date` | Ngày thực gửi dạng YYYY-MM-DD. Không dùng ngày phải gửi (SLA). Portal quy đổi thời điểm theo giờ Thái Bình Dương, giữ nguyên giá trị chỉ có ngày. Với đơn tồn, ngày nhãn hoặc lần đầu thấy tracking có thể là dữ liệu ước tính, cần đối chiếu trước khi gửi. |
| 5 | `carrier-code` | Mã hãng theo bảng bên dưới. Tên nhà in và tên tuyến không tự động trở thành hãng. |
| 6 | `carrier-name` | Chỉ khai khi chọn `Other`, lúc đó phải có tên hãng thật. Portal hiện để trống và không tự chọn `Other`. |
| 7 | `tracking-number` | Bắt buộc trong Tracking Center. Giữ chuỗi 1–50 ký tự chữ và số, kể cả số 0 đầu. Xem quy tắc USPS bên dưới. |
| 8 | `ship-method` | Mẫu Amazon cho phép để trống. Portal vẫn yêu cầu dịch vụ đã xác định để gửi. Tên dịch vụ tối đa 50 ký tự. |
| 9 | `transparency_code` | Portal để trống. Nếu ASIN tham gia Transparency, phải xử lý mã của từng sản phẩm theo yêu cầu Amazon trước khi gửi. |
| 10–13 | `ship_from_address_name`, `ship_from_address_line1`, `ship_from_address_line2`, `ship_from_address_line3` | Tên và địa chỉ thực của kho xuất. Portal để trống. |
| 14–16 | `ship_from_address_city`, `ship_from_address_county`, `ship_from_address_state_or_region` | Thành phố, quận, bang hoặc vùng của kho xuất. Portal để trống. |
| 17–19 | `ship_from_address_postalcode`, `ship_from_address_countrycode`, `ship_from_supply_source_id` | Mã bưu chính, quốc gia, mã nguồn cung. Portal để trống. Kiểm tra kho xuất trong Seller Central khi có nhiều kho hoặc giao xuyên biên giới. |

Khi cả đơn có cùng thông tin giao hàng, Portal có thể gộp thành một dòng với cột 2–3 trống. Khi chọn một phần đơn hoặc có nhiều tracking, phải giữ đúng dòng và số lượng. Portal không tự tạo mã Transparency hoặc suy địa chỉ kho từ địa chỉ khách.

## Hãng và dịch vụ đã cấu hình

Cột trái là mã hãng xuất ra. Cột phải là tên dịch vụ Portal cho phép, dựa trên sản phẩm của từng hãng và dữ liệu cũ. Amazon mô tả `ship-method` là trường văn bản. Danh sách này không bảo đảm mọi dịch vụ đều khả dụng cho mọi shop hoặc tuyến.

| carrier-code và nguồn | ship-method |
|---|---|
| [USPS](https://postalpro.usps.com/IMPB_Service_Type_Codes) | USPS First Class, USPS Ground Advantage, USPS Priority Mail, USPS Priority Mail Express, USPS Media Mail, USPS Parcel Select |
| [UPS](https://www.ups.com/us/en/support/shipping-support/shipping-services/domestic) | UPS Ground, UPS Ground Saver, UPS 3 Day Select, UPS 2nd Day Air, UPS Next Day Air, UPS Next Day Air Saver, UPS Next Day Air Early |
| [UPS Mail Innovations](https://sellercentral.amazon.com/help/hub/reference/external/G641?ots=1) | UPS Mail Innovations |
| [FedEx](https://developer.fedex.com/api/en-vg/catalog/service-availability/docs.html) | FedEx Ground, FedEx Home Delivery, FedEx 2Day, FedEx Express Saver, FedEx First Overnight, FedEx Priority Overnight, FedEx Standard Overnight |
| [FedEx SmartPost](https://developer.fedex.com/api/en-vg/catalog/service-availability/docs.html) | FedEx SmartPost |
| [DHL](https://www.dhl.com/content/dam/dhl/global/dhl-express/documents/pdf/service-and-rate-guide-us-en.pdf#page=6) | DHL Express Worldwide |
| [DHL eCommerce](https://www.dhl.com/us-en/home/ecommerce/shipping-services/domestic-shipping-services.html) | DHL Parcel Ground, DHL Parcel Expedited, DHL Parcel Expedited Max, DHL Parcel Plus Ground, DHL Parcel Plus Expedited, DHL Parcel Plus Expedited Max |
| [OnTrac](https://www.ontrac.com/express-delivery/) | OnTrac Express |
| [Canada Post](https://www.canadapost-postescanada.ca/cpc/en/support/personal/international-destination-details.page?countrycode=US) | Canada Post Tracked Packet USA, Canada Post Expedited Parcel USA, Canada Post Xpresspost USA |
| [SF Express](https://www.sf-international.com/us/en/?source=1) | SF Standard Express, SF Economy Express |
| [Royal Mail](https://www.royalmail.com/sending/international/international-tracked) | Royal Mail International Tracked |
| [Yun Express](https://www.yunexpress.com/our-solutions/b2c/standard-express) | YunExpress Standard Express |
| [UniUni](https://www.uniuni.com/breaking-news-uniuni-launches-self-fulfillment-shipping-integration-on-amazon-u-s/) | UniUni Standard |

**32 mã chỉ nhận diện hãng** — 4PX, A-1, AAA Cooper, ABF, Asendia, Best Buy, Blue Package, CEVA, China Post, Conway, Estes, Fedex Freight, First Mile, Hongkong Post, Hunter Logistics, India Post, JCEX, Lasership, Newgistics, Old Dominion, OSM, Pilot Freight, R+L, Roadrunner, Saia, SFC, StreamLite, UPS Freight, Urban Express, XPO Freight, Yanwen, Yellow Freight. Portal vẫn hiện tên hãng và báo thiếu dịch vụ khi chưa có cặp tương ứng. Chỉ bổ sung dịch vụ sau khi đối chiếu với nhãn hoặc dữ liệu hãng.

- Ưu tiên dịch vụ vendor trả về. Dữ liệu cũ có thể đặt cả tên dịch vụ trong ô hãng. Chỉ ghép tên ngắn với đúng hãng tương ứng, ví dụ `Ground` đi với UPS hoặc FedEx. [UPS đã đổi tên SurePost thành Ground Saver](https://www.ups.com/us/en/support/shipping-support/shipping-costs-rates/ups-ground-saver).
- UniUni là trường hợp riêng ngoài danh sách mã công khai trong bảng G641 đã tra cứu. [UniUni hướng dẫn cho Mỹ](https://www.uniuni.com/breaking-news-uniuni-launches-self-fulfillment-shipping-integration-on-amazon-u-s/) cần cấu hình kết nối trước. Trên form chọn hãng UniUni, dịch vụ Other và nhập Standard. `Other` ở đây là lựa chọn dịch vụ. File TSV của Portal giữ `UniUni Standard`. Cần xác minh danh sách hãng của từng shop theo [FAQ của Amazon](https://sellercentral.amazon.com/help/hub/reference/external/G202014610?ots=1).
- Nếu dữ liệu hãng, dịch vụ và tracking mâu thuẫn, đối chiếu nhãn thực tế trước khi gửi. Không chọn USPS chỉ vì một hãng đối tác giao chặng cuối qua USPS.

## Cách đọc USPS

Với TwinklPrint, `Priority` là tên gói nội bộ. Portal xác định dịch vụ từ mã USPS hợp lệ có trong bảng khi hãng khớp. Tên dịch vụ cụ thể như `Priority Mail` vẫn được đối chiếu với mã trên nhãn.

Portal kiểm tra mã 22 số có đầu 92, 93 hoặc 94, ba số mã dịch vụ và số kiểm tra Mod 10. Với mã định tuyến, Portal chỉ tách `420` và ZIP 5 hoặc 9 số khi phần còn lại hợp lệ. [Cấu trúc theo Publication 199](https://mailomg.com/wp-content/uploads/2026/02/Pub-199_v33_07102025.pdf#page=148).

| Mã dịch vụ ví dụ | Dịch vụ |
|---|---|
| 001, 144, 346, 359 | USPS Ground Advantage |
| 055, 058, 124, 125 | USPS Priority Mail |
| 701, 712 | USPS Priority Mail Express |
| 490 | USPS Media Mail |
| 612 | USPS Parcel Select |

Bảng nội bộ dùng 170 mã dịch vụ đã chọn từ [USPS Appendix I, 24/06/2026](https://postalpro.usps.com/mnt/glusterfs/2026-06/Service_Type_Codes_Appendix_I_06242026.xlsx) và [Global Direct Entry, bảng B](https://prc.arkcase.com/api/prc-dockets/filing/downloadFile?fileId=204670&inline=true#page=14). Mã hoàn hàng và mã chưa rõ không được dùng để tự suy dịch vụ.

Riêng Mangotee với nhãn `FASTUS` hoặc `supplier` vẫn chỉ dùng tuyến `921449…` đã kiểm chứng. Với nhãn `supplier`, Portal cũng nhận diện USPS Ground Advantage từ mã hợp lệ khi Mangotee trả về dịch vụ chung `standard`. Khi có hãng USPS rõ ràng, áp dụng cùng bảng mã USPS cho 7 vendor. Với các tuyến chuyển tiếp LNG Group đã cấu hình, giữ quy tắc nhận diện theo tracking. Không sửa mã gốc trong cơ sở dữ liệu.
