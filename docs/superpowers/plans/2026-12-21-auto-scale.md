# Auto Scale Text · Phase 1A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Kiểm chứng khả năng dựng đúng một PNG từ một trường text trên mỗi dòng hàng Amazon, đối chiếu với file chuẩn và quyết định mẫu nào nên thử trên Portal.

**Architecture:** Công cụ CommonJS ngoại tuyến chạy từng phiên bản mẫu trong tiến trình riêng. Hàm chọn variant và tính bố cục thuần tách khỏi đọc file, Canvas và Sharp. Kết quả được duyệt cục bộ trước khi đề xuất tích hợp Production.

**Tech Stack:** Node.js, Jest, Joi hiện có. Đề xuất `@napi-rs/canvas` và `sharp` là devDependencies trong đợt thử.

**Spec:** [Thiết kế Auto Scale](../specs/2026-12-21-auto-scale-design.md)

## Global Constraints

- Tài liệu đề xuất để review. Mọi checkbox là công việc tương lai. Phạm vi thực thi chỉ bao gồm Phase 1A.
- Không bootstrap ứng dụng, kết nối Mongo/Redis, tải URL, gọi vendor hay ghi vào task thật. Không lưu dữ liệu khách hàng, font thương mại hoặc file in vào Git.
- Một phiên bản, một ASIN, một trường chữ, một đầu ra. Chuyển manual khi có ảnh, kết quả mơ hồ, ký tự không được hỗ trợ hoặc thiếu đối chứng.
- Tối đa 24 code point, 512 px cho font, 32 triệu pixel cho mỗi ảnh. Giữ nguyên chuỗi, màu, alpha, kích thước và DPI. Chỉ nhận PNG sRGB.
- Tất cả kết quả phải qua người duyệt. Đợt này không đụng schema, PR frontend, trạng thái QC, KPI hoặc job production.

## Review Focus

1. Ảnh có khai báo nhưng không tải được vẫn chặn đường text (Task 1).
2. Thay đổi thứ tự option không đổi variant. Trùng nhãn hoặc thừa lựa chọn phải bị chặn (Task 1).
3. Symlink, font sai, ảnh quá lớn và hình nền sai kích thước bị loại trước khi vẽ (Task 2).
4. Dấu tiếng Việt, glyph thiếu, chữ nghiêng và biên mực trên dưới không được cắt hoặc đổi font (Task 3).
5. So sai file tham chiếu, lặp mã case hay xóa ca lỗi khỏi mẫu số đều làm sai quyết định (Task 4–5).

---

## Chuẩn bị dữ liệu và file

- [ ] Lập bảng cục bộ cho năm ASIN theo thứ tự trong spec. Với mỗi mẫu ghi người phụ trách, phiên bản PSD, biến thể, quyền dùng font, số cặp QC sẵn có và lý do bỏ qua. Kiểm tra khả năng xuất nền sạch và lớp phủ. Chỉ chọn mẫu có chữ phẳng tái tạo được. Nếu chưa có cặp thật, hoàn thành các test tổng hợp trước.
- [ ] Chọn thư mục làm việc riêng ngoài Git. Mỗi phiên bản gồm `template.json`, các file theo manifest, `cases.json`, `references/<id>.png` và `references/index.json`. Designer xác nhận từng cặp bằng chính đơn gốc trước khi ẩn danh. Không lấy ảnh chuẩn làm lớp nền.
- [ ] Lưu `references/index.json` dạng mảng `{id, asin, version, inputDigest, pngDigest}`. Tạo SHA-256 của byte PNG và JSON UTF-8 `[asin,version,field,value,sortedOptions]`, trong đó sortedOptions là cặp [label,value] theo thứ tự mã UTF-16 của label. Tách bước xác nhận bộ chuẩn khỏi bước render. Không tự cập nhật chuẩn trong lần chạy.
- [ ] Dùng đúng Node và nền tảng Linux của worker dự kiến, ghi lại phiên bản. Mỗi task chạy Jest từ root bằng `npm test -- --runTestsByPath <đường dẫn test>`. Commit theo danh sách file của task sau khi test xanh.

Các đường dẫn dưới đây dùng thư mục gốc repo. Tạo file JS trong `tools/scripts/autoScale/`, test tương ứng trong `tests/tools/autoScale/`. Task 2 và 3 cập nhật `package.json` cùng `package-lock.json`. Không thêm phụ thuộc cho backend chạy thật.

### Task 1 · Chọn mẫu và variant

**Files:** `tools/scripts/autoScale/select.js`, `tests/tools/autoScale/select.test.js`.

**Interfaces:** `validateTemplate(raw) -> template` hoặc lỗi `INVALID_TEMPLATE`. `select(template, item) -> {status:'MATCH', text, fill, variantIndex}` hoặc `{status:'MANUAL', reason}`. Dùng số thứ tự variant từ 0. Item theo hợp đồng trong spec.

- [ ] Viết test bằng manifest minh họa, `item` hợp lệ có text `'001'` và option đảo thứ tự. Mỗi thay đổi đầu vào chạy trên bản sao độc lập.

```js
expect(select(template, item)).toEqual({status:'MATCH', text:'001', fill:'#BC2525', variantIndex:0})
expect(select(template, withInputs({images:[{assetId:null}]})).reason).toBe('IMAGE_PRESENT')
expect(select(template, withInputs({options:duplicateColor})).reason).toBe('OPTION_MISMATCH')
expect(select(template, withInputs({options:extraOption})).reason).toBe('OPTION_MISMATCH')
expect(select(template, {...item, parsed:false}).reason).toBe('UNVERIFIED_INPUT')
expect(select(template, {...item, identicalCopies:false}).reason).toBe('MULTIPLE_OUTPUTS')
expect(select(template, {...item, version:'v2'}).reason).toBe('TEMPLATE_MISMATCH')
expect(() => validateTemplate(duplicateVariant)).toThrow('INVALID_TEMPLATE')
```

- [ ] Chạy `npm test -- --runTestsByPath tests/tools/autoScale/select.test.js`. Xác nhận lỗi do thiếu module.
- [ ] Dùng Joi không ép kiểu. Kiểm tra kích thước, hộp nằm trong trang, minPx ≤ maxPx, màu #RRGGBB và variant duy nhất. Kiểm tra parsed, needsReview, trường ảnh và option theo spec. Từ chối dữ liệu sai hình dạng. Text trống, trùng, sai nhãn, quá dài hoặc có dấu cấm trả `TEXT_UNSUPPORTED`.
- [ ] Bổ sung test bảng cho 24 và 25 ký tự, dấu phân cách, chuỗi trắng, option thiếu và hộp vượt trang. Chạy lại suite trên, tất cả PASS.
- [ ] Commit hai file với `feat(production): select eligible single-text render cases`.

### Task 2 · Đọc tài nguyên và xác thực template

**Files:** `tools/scripts/autoScale/assets.js`, `tests/tools/autoScale/assets.test.js`, hai file npm ở trên.

**Interfaces:** `loadAssets(root, template) -> Promise<{base, front, font}>` trả ba Buffer sau khi kiểm tra. `readPng(root, name, template) -> Promise<Buffer>` dùng lại cho ảnh QC.

- [ ] Viết test dùng thư mục tạm, ảnh tổng hợp và các tên giả.

```js
await expect(readPng(root, '../other.png', template)).rejects.toThrow('UNSAFE_PATH')
await expect(readPng(root, 'escape.png', template)).rejects.toThrow('UNSAFE_PATH')
await expect(loadAssets(root, wrongSize)).rejects.toThrow('INVALID_IMAGE')
await expect(loadAssets(root, oversized)).rejects.toThrow('INVALID_IMAGE')
await expect(loadAssets(root, missingFont)).rejects.toThrow('FONT_MISSING')
expect((await loadAssets(root, template)).base).toEqual(basePng)
```

- [ ] Chạy `npm test -- --runTestsByPath tests/tools/autoScale/assets.test.js` và xác nhận lỗi thiếu module.
- [ ] Thêm Sharp bằng `npm install --save-dev --save-exact sharp`. Dùng fs.realpath, từ chối symlink, đường dẫn tuyệt đối hoặc phân cách thư mục, kiểm tra thư mục cha thực. Dùng Sharp với giới hạn pixel trước giải mã, kiểm tra PNG một trang, sRGB, chiều ảnh. Không trả exception có đường dẫn ra log.
- [ ] Chạy lại suite trên Linux với symlink thật trỏ ra ngoài và ảnh sai định dạng. Yêu cầu PASS.
- [ ] Commit bốn file với `feat(production): validate local render assets`.

### Task 3 · Đo và vẽ chữ với Canvas

**Files:** `tools/scripts/autoScale/text.js`, `tests/tools/autoScale/text.test.js`, `tests/tools/autoScale/fixtures/font.ttf`, `tests/tools/autoScale/fixtures/LICENSE.txt`, hai file npm. Dùng font thử có quyền phân phối kèm giấy phép và đủ các ký tự test.

**Interfaces:** `prepareFont(font, proof) -> family` với proof gồm `{sha256, allowedCharacters}` do designer kiểm tra theo spec. `drawText(template, match, family, proof) -> {layer, px, bounds}` với layer là Buffer PNG trong suốt, bounds là biên mực thực trên trang, hoặc lỗi có mã để chuyển manual.

- [ ] Viết test kiểm tra bằng buffer pixel giải mã, gồm chữ nghiêng hoặc nhô trái. Dùng font fixture duy nhất, không dựa vào font mặc định của hệ điều hành.

```js
expect(() => prepareFont(wrongBytes, proof)).toThrow('FONT_MISMATCH')
expect(() => draw('A🪐')).toThrow('GLYPH_UNSUPPORTED')
expect(() => draw('WWW', tinyBox)).toThrow('TEXT_OVERFLOW')
expect(draw('Li').px).toBe(120)
expect(draw('WWWWWWWWWWWW').px).toBeLessThan(120)
expect(inkInside(await alphaBounds(draw('Đặng Ý').layer), box)).toBe(true)
expect(centerErrorPx(await alphaBounds(draw('Ágj').layer), box)).toBeLessThanOrEqual(1)
```

- [ ] Chạy `npm test -- --runTestsByPath tests/tools/autoScale/text.test.js`. Xác nhận thiếu hàm vẽ.
- [ ] Cài `npm install --save-dev --save-exact @napi-rs/canvas`. Kiểm tra digest, đăng ký font bằng alias riêng, từ chối ký tự ngoài danh sách đã kiểm. Giới hạn pilot ở chữ Latin có dấu dạng dựng sẵn, chữ số, dấu cách và dấu câu được duyệt. Chặn ký tự điều khiển và tổ hợp chưa kiểm chứng. Không sửa chuỗi để vượt kiểm tra.
- [ ] Dùng baseline alphabetic và align left. Với lề trái L, phải R, trên A và dưới D từ actual bounding box, vẽ ở `x = centerX + (L - R)/2`, `y = centerY + (A - D)/2`. Giảm từng px từ maxPx tới minPx. Vẽ thử có lề ngoài hộp, kiểm alpha trước khi đưa lên trang. Không nhận lớp chữ rỗng hoặc chạm mép canvas thử.
- [ ] Chạy lại suite trên Linux. Mỗi ca PASS, không fallback font. Commit các file trên với `feat(production): fit verified text inside printable bounds`.

### Task 4 · Ghép PNG và so với bản chuẩn

**Files:** `tools/scripts/autoScale/compare.js`, `tests/tools/autoScale/compare.test.js`.

**Interfaces:** `verifyReference(root, template, item, entry) -> Promise<Buffer>` dùng readPng và index đã chốt. `compose(template, assets, layer) -> Promise<Buffer>`. `compare(candidate, reference) -> Promise<{diff, changedPixels}>` so RGBA đã giải mã.

- [ ] Dùng ảnh fixture tổng hợp có nền trong suốt, chữ đỏ và lớp phủ xanh che một điểm. Kiểm tra trước khi viết các hàm.

```js
await expect(verifyReference(root, template, item, wrongDigest)).rejects.toThrow('REFERENCE_MISMATCH')
await expect(verifyReference(root, template, item, wrongDpi)).rejects.toThrow('REFERENCE_MISMATCH')
expect(await pixel(png, 0, 0)).toEqual([0,0,0,0])
expect(await pixel(png, 8, 8)).toEqual([0,0,255,255])
expect(await pixel(png, 9, 9)).toEqual([255,0,0,255])
expect(await metadata(png)).toMatchObject({width:1200,height:1500,density:300,hasAlpha:true,space:'srgb'})
expect((await compare(png, rerendered)).changedPixels).toBe(0)
expect((await compare(png, alteredOnePixel)).changedPixels).toBe(1)
```

- [ ] Chạy `npm test -- --runTestsByPath tests/tools/autoScale/compare.test.js`. Xác nhận lỗi thiếu module.
- [ ] Kiểm tra đúng ID, ASIN, phiên bản, hai digest, kích thước và DPI trước khi dùng ảnh chuẩn. Dùng Sharp ghép `base → layer → front`, cố định alpha, sRGB, mật độ. Đọc lại ảnh và chặn khác biệt đặc tả file. So từng pixel RGBA, đếm một lần khi bất kỳ kênh nào khác. Đánh dấu điểm khác trên ảnh diff dễ nhìn. Không tự quyết QC bằng số pixel.
- [ ] Chạy lại suite và kiểm tra cả hai lần render độc lập. Khi PASS, commit hai file với `feat(production): compare print PNGs against verified references`.

### Task 5 · Chạy theo lô và tính kết quả QC

**Files:** `tools/scripts/autoScale/replay.js`, `tools/scripts/autoScale/report.js`, `tests/tools/autoScale/replay.test.js`, `tests/tools/autoScale/report.test.js`.

**Interfaces:** `replay(root, out) -> Promise<rows>` xử lý một phiên bản. `summarize(rows, reviews, variantCount) -> {total, paired, rendered, approved, critical, eligible, reasons}`. Review có dạng `{id, verdict: 'PASS'|'REJECT', critical: boolean}`. Mỗi hàng lưu id ẩn danh, số thứ tự nhóm đầu vào đã khử trùng, trạng thái đối chứng, variantIndex, kết quả, mã lỗi và thời gian. Không đưa text hoặc digest khách vào báo cáo xuất ra.

- [ ] Dựng bộ kiểm thử gồm 20 cặp độc lập, 1 variant. Thêm từng lỗi riêng để giữ nguyên mẫu số khi lỗi xảy ra sau khi xác minh cặp.

```js
await expect(replay(duplicateIds, out)).rejects.toThrow('DUPLICATE_ID')
await expect(replay(root, existingOut)).rejects.toThrow('OUTPUT_EXISTS')
expect(resultFor(batch, 'no-ref')).toMatchObject({status:'MANUAL',reason:'REFERENCE_MISSING'})
expect(resultFor(batch, 'after-error').status).toBe('REVIEW')
expect(summarize(fiveManual, pass15, 1)).toMatchObject({paired:20,approved:15,eligible:false})
expect(summarize(rows20, pass19OneMinorReject, 1).eligible).toBe(true)
expect(summarize(rows20, pass19OneCritical, 1).eligible).toBe(false)
expect(summarize(rows20, pass20, 2).eligible).toBe(false)
expect(summarize(sameContentTwice, pass20, 1).paired).toBe(19)
expect(summarize(rows20, pass19MissingOne, 1).eligible).toBe(false)
expect(serializedLogs).not.toContain('Private test name')
```

- [ ] Chạy `npm test -- --runTestsByPath tests/tools/autoScale/replay.test.js tests/tools/autoScale/report.test.js`. Xác nhận lỗi thiếu module.
- [ ] Tạo CLI `node tools/scripts/autoScale/replay.js <root> <out>`. Kiểm tra ID khớp `^[A-Za-z0-9_-]{1,64}$` và duy nhất. Tạo thư mục mới, từ chối ghi đè. Chỉ đọc các file quy ước trong root, kiểm tra symlink cả thư mục references. Dừng phiên bản nếu lỗi template, font hoặc index trùng. In duy nhất mã lỗi an toàn.
- [ ] Đóng băng danh sách cặp hợp lệ trước khi thử render. Tính theo inputDigest, lấy ID đầu theo thứ tự từ điển cho mỗi nhóm, không chọn lại theo kết quả. Giữ mọi dòng để đo độ phủ. Mỗi ca thử chạy hai lần, pixel khác nhau trả `NONDETERMINISTIC`. Ghi riêng `<id>/candidate.png`, `<id>/diff.png` khi thành công và `results.json` cho cả lô. Ca lỗi không để lại PNG dùng được. Báo cáo phiên bản, thời gian và bộ nhớ đỉnh. Exit 0 khi lô hoàn tất kể cả có MANUAL, 1 khi lỗi cả lô.
- [ ] Tạo CLI `node tools/scripts/autoScale/report.js <out> <reviews.json>`. Từ chối review ID lạ, lặp hoặc duyệt case MANUAL. Xuất số liệu tổng hợp. Chỉ đề nghị pilot khi có ít nhất 20 cặp khác nhau, đủ từng variant, mọi file REVIEW đã được xem, đạt ít nhất 95% trên số cặp đã chốt và không có lỗi nghiêm trọng. MANUAL không được tính là PASS. Tách thống kê số dòng dựng được trên toàn bộ dòng đầu vào.
- [ ] Chạy lại hai suite, sau đó `npm test -- --testPathPatterns=tests/tools/autoScale` và `npm run test:architecture -- --runInBand`. Tất cả PASS. Kiểm tra `npm ci` và chạy lại trên Linux sạch trước khi dùng dữ liệu thật.
- [ ] Commit bốn file với `feat(production): replay text templates and summarize QC outcomes`.

## Chạy thử và bàn giao

- [ ] Designer ký xác nhận danh sách ký tự trong `font-proof.json`, quyền font, từng variant và từng bản chuẩn độc lập. QC ghi trước danh sách cặp gồm tên dài và ngắn. Không thay mẫu sau khi xem kết quả.
- [ ] Chạy CLI trên dữ liệu tổng hợp rồi chạy từng phiên bản theo thứ tự trong spec. Đo phút setup, thời gian làm tay và thời gian review cùng một bộ mẫu. Ghi riêng số dòng thiếu bằng chứng đầu vào hoặc thiếu file từ bước chuẩn bị.
- [ ] QC đối chiếu nguyên văn, dấu, màu, khoảng cách, vị trí, lớp phủ, alpha, mặt in, pixel và DPI. Sai chữ, option, mất chữ, kích thước hoặc mặt in là lỗi nghiêm trọng. Ghi nhận lần đầu và giữ nguyên kết quả khi sửa phiên bản.
- [ ] Báo cáo mỗi ASIN và phiên bản gồm số ứng viên, số cặp, số chuyển manual theo lý do, số được duyệt, lỗi nghiêm trọng, tỷ lệ bao phủ, thời gian và đề xuất bật thử hoặc giữ manual. Xếp lại ưu tiên theo 7 ngày gần nhất. Dọn file thử riêng tư theo quy định lưu trữ.
- [ ] Nếu đạt, lập kế hoạch tích hợp riêng cho Design, Catalog, Production, Media và Portal theo spec. Bắt buộc kiểm tra chạy trùng, đổi template, chỉnh tay, hủy đơn, quyền shop, QC và tắt tính năng trước khi dùng trên đơn thật. Nếu chưa có mẫu đạt, giữ quy trình hiện tại và tổng hợp giới hạn kỹ thuật.
