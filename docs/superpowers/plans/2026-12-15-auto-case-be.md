# Auto Case Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Tự mở và gỡ 16 nguyên nhân đúng đối tượng, giữ workflow cũ cho dữ liệu chưa phân loại và cho phép khắc phục lỗi một cách có kiểm soát.

**Architecture:** Đặt policy ở order, chỉ gọi liên module qua public.js. Tách hàm thuần quyết định trạng thái khỏi ghi transaction và nguồn sự kiện. Tận dụng scheduler, worker, outbox và projection sẵn có nếu phù hợp.

**Tech Stack:** Node.js 24, CommonJS, Express, Joi, Mongoose, MongoDB, BullMQ, Redis, Jest.

**Spec:** [Đặc tả Auto Case](../../order/2026-12-15-auto-case-design.md) · BE `ec0e544b` · FE `bfe5976c`.

## Global Constraints

- Ngày lập 15/12/2026. Đây là tài liệu triển khai dự kiến. Các đoạn mã mô tả giao diện và hành vi cho test, chưa thay đổi ứng dụng.
- Tạo worktree độc lập từ origin/develop mới nhất khi được giao code. So lại diff với mốc ghi trong spec. Giữ nguyên thay đổi của người khác. Không commit trực tiếp develop/main. Không tự merge, deploy hay backfill.
- Mỗi task có vòng test đỏ → thay đổi nhỏ nhất → test xanh → review diff → commit đúng phạm vi. Thực hiện từng ô, tách các ca test thành vòng riêng nếu cần. Chạy lệnh tại root repo tương ứng. Không dùng dữ liệu cá nhân, credential hay API vendor thật trong test.
- Ghi kết quả và SHA vào PR. Đọc AGENTS.md, .github/CI.md và hướng dẫn phát triển tại repo trước khi code. Không thêm dependency. Các đường dẫn ghi trong từng task tính từ root repo trừ khi có chỉ dẫn khác.

- Mọi file sản phẩm bên dưới dùng tiền tố `src/modules/` trừ `src/runtime/`, `src/config/`, `docs/` và `tests/`. Những file ghi “Tạo” là mới. Giữ đọc Mongo tại repository và dùng lean. Chưa nối writer trước khi blocker và consumer tương thích. Không gọi ngược qua đường nội bộ của module khác.
- Các đoạn test là phần assertion cốt lõi để ghép vào fixture của suite đã chỉ ra. Với suite mới, dùng Jest CommonJS, thiết lập ObjectId giả và thời gian UTC cố định. Các suite persistence dùng MongoMemoryReplSet và transaction như `tests/operations/orderConcurrency.persistence.test.js`. Dùng `npm test -- ...` vì script đã đặt maxWorkers. Không ghép thêm runInBand.

## Thứ tự và ranh giới

| Đợt | Tasks | Điều kiện sang đợt sau |
|---|---|---|
| BE-1 | B01–B04 | Schema, API và blocker tương thích, FE có fixture. Tất cả nguồn mới đang tắt |
| BE-2 | B05–B06 | Không đóng nhầm Case tay, retry không tạo vendor order thứ hai |
| BE-3 | B07–B09 | Tín hiệu vendor, shipment, kết quả Amazon và deadline đã kiểm tra trong shadow |
| BE-4 | B10–B11 | Đối soát, migration có thể chạy lại, FE đã đọc đúng nhiều Case. Bật theo nhóm sau nghiệm thu |

### Giao diện nội bộ đề xuất

```js
// order/services/autoCasePolicy.js — một quyết định ứng với một reason và một scope
const signal = {
  shopId: 'shop1', orderId: 'o1', orderItemId: 'i1', vendorSubmissionId: 'v1', shipmentId: 's1',
  scopeType: 'SHIPMENT', scopeId: 's1', reasonCode: 'TRACKING_DELAYED',
  state: 'ACTIVE', evidenceAt: new Date('2026-12-15T04:00:00Z'), eventId: 'poll-1',
  errorCode: null, runId: null
}
// state ∈ ACTIVE, CLEARED, OBSOLETE, UNKNOWN. Dùng ID thật đã xác minh ở môi trường chạy.
// order/public.js → reconcileOrderCase(signal, { session, mode }) → Promise<{ effect, caseId }>
// effect ∈ OPENED, REFRESHED, RESOLVED, CANCELLED, UNCHANGED, REVIEW.
// mode ∈ off, shadow, live. Shadow chỉ trả dự kiến, cấm mọi side effect.
```

`reconcileOrderCase` chỉ là public port nội bộ, không tạo route HTTP tùy ý truyền signal. Các module map sự kiện nghiệp vụ sang signal, không tự gán blocking. Hàm policy phải lấy cờ và quyền theo nguồn máy chủ. Với action do người dùng gọi, luôn dùng authContext hiện tại.

### Mẫu tham chiếu cho các hàm thuần B03, B08, B09

Đặt mỗi hàm vào file đã phân công ở task tương ứng. B03 chỉ sử dụng sau khi xác minh item thuộc đơn. Với R10/R11, hàm trả nguyên nhân cần mở từ snapshot hợp lệ. Không dùng mảng rỗng làm lệnh đóng hàng loạt, mỗi hành động gỡ cần bằng chứng trong spec.

```js
function summarizeCases(rows) {
  const open = rows.filter(r => r.status === 'OPEN')
  const blockers = open.filter(r => r.blocking !== false)
  return {
    caseStatus: open.length ? 'OPEN' : 'NONE',
    openCaseCount: open.length,
    blockingCaseCount: blockers.length,
    hasBlockingCase: blockers.length > 0,
    hasOrderLevelBlock: blockers.some(r => !r.orderItemId || r.scopeType === 'ORDER'),
    blockingOrderItemIds: [...new Set(blockers.filter(r => r.orderItemId).map(r => String(r.orderItemId)))]
  }
}

function blocksItem(summary, orderItemId) {
  if (summary.hasBlockingCase == null) return summary.caseStatus === 'OPEN'
  if (!summary.hasBlockingCase) return false
  if (summary.hasOrderLevelBlock || !orderItemId || !summary.blockingOrderItemIds?.length) return true
  return summary.blockingOrderItemIds.includes(String(orderItemId))
}

function missingTrackingReasons({ submittedAt, shipByDate, eligible, validTracking }, now) {
  if (!eligible || validTracking) return []
  const reasons = []
  if (submittedAt && +now >= +new Date(submittedAt) + 48 * 3600000) reasons.push('TRACKING_DELAYED')
  if (shipByDate && +now >= +new Date(shipByDate)) reasons.push('SHIP_BY_OVERDUE')
  return reasons
}

function uploadSignal(outcome) {
  if (outcome === 'FAILED') return 'ACTIVE'
  if (outcome === 'CONFIRMED') return 'CLEARED'
  return 'UNKNOWN'
}
```

**Hợp đồng test** — chạy test từng task trước khi đưa hàm vào source. `blocksItem` chỉ trả trạng thái hiển thị/điều hướng. Quyền gửi lại luôn đọc blocker mới nhất của order và đúng submission trong service. Thêm cặp test item A có blocker riêng và item B vẫn được làm việc, sau đó thêm blocker toàn đơn và xác minh B bị chặn.

### B01 · Schema và khóa chống trùng

**Files**
- Sửa order/constants/orderStatuses.js, order/models/orderCase.model.js, order/models/order.model.js
- Tạo order/services/autoCasePolicy.js và order/scripts/ensureAutoCaseIndexes.js
- Test — tests/order/models/orderCase.model.test.js và tạo tests/order/services/autoCasePolicy.test.js

**Interfaces** — scopeType và scopeId phải trỏ cùng order. Xuất `caseKey(signal) → string` và `policyFor(reasonCode) → {caseType, blocking, autoResolve}`. R15/R16 autoResolve=false.

- [ ] Viết test trước. Khóa của hai shipment khác nhau phải khác dù chung order. Từ chối reason ngoài bảng.

```js
const { caseKey, policyFor } = require('../../../src/modules/order/services/autoCasePolicy')
const s = { shopId:'a', orderId:'b', reasonCode:'TRACKING_DELAYED', scopeType:'SHIPMENT', scopeId:'c' }
expect(caseKey(s)).toBe('a:b:TRACKING_DELAYED:SHIPMENT:c')
expect(caseKey({ ...s, scopeId:'d' })).not.toBe(caseKey(s))
expect(policyFor('REFUND')).toMatchObject({ blocking:false, autoResolve:false })
expect(policyFor('ADDRESS_INVALID').blocking).toBe(true)
expect(() => policyFor('UNKNOWN')).toThrow()
```

- [ ] Chạy `npm test -- orderCase.model autoCasePolicy`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Tạo bảng policy đủ 16 dòng theo spec, kiểm tra kiểu scope hợp lệ và ID không rỗng trước khi ghép `[shopId,orderId,reasonCode,scopeType,scopeId].join(':')`. Key không chứa ngày hay job ID.
- [ ] Khai báo các field phần 3 của spec. Không default count=0 cho order cũ chưa migrate. Chỉ SYSTEM bắt buộc reason, scope, key. Định nghĩa index `{deduplicationKey:1}` với `{name:'uniq_open_system_case',unique:true,partialFilterExpression:{source:'SYSTEM',status:'OPEN',deduplicationKey:{$type:'string'}}}`.
- [ ] Script mặc định liệt kê trùng và index hiện có, từ chối apply khi trùng, không gọi syncIndexes để xóa index cũ. Kiểm tra kế hoạch query trước khi thêm index cho bộ lọc.
- [ ] Chạy lại đúng lệnh trên. PASS với đủ 16 policy, duplicate OPEN bị từ chối, hai dòng lịch sử khác đợt và nhiều MANUAL vẫn hợp lệ.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(order): define scoped case policy and active keys"`.

### B02 · Vòng đời, đồng thời và lịch sử

**Files**
- Sửa order/repositories/orderCase.repository.js, order/services/orderCase.service.js, order/public.js
- Tạo order/services/autoCase.service.js. Tận dụng transaction, timeline và audit của orderCase.service.js
- Test — Tạo tests/order/autoCase.persistence.test.js, sửa tests/order/services/orderCase.service.test.js

**Interfaces** — `reconcileOrderCase` sử dụng policy B01. Repository thêm `findOpenSystemByKey(key,session)`, `findLatestSystemByKey(key,session)` và conditional update theo trạng thái và phiên bản.

- [ ] Viết test trước. Hai worker đồng thời, event cũ đến sau khi đóng, và Case tay cùng loại. Fixture seed order + shipment thật trong Mongo tạm, pass ID tương ứng vào signal.

```js
const send = s => orderPublic.reconcileOrderCase(s, { mode:'live' })
await Promise.all([send(signal), send(signal)])
expect(await OrderCase.countDocuments({ source:'SYSTEM', status:'OPEN' })).toBe(1)
const clear = { ...signal, eventId:'e2', state:'CLEARED', evidenceAt:new Date(+signal.evidenceAt + 1) }
expect((await send(clear)).effect).toBe('RESOLVED')
expect((await send(signal)).effect).toBe('UNCHANGED')
expect((await OrderCase.findById(manualId)).status).toBe('OPEN')
```

- [ ] Chạy `npm test -- autoCase.persistence orderCase.service orderConcurrency.persistence`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Xác minh shop, item và liên kết của scope qua public port hoặc dữ liệu nguồn đáng tin cậy. Nếu off thì không ghi. Shadow trả cùng quyết định dự kiến. Không áp dụng sự kiện UNKNOWN, sai liên kết, cũ hơn hoặc đã xử lý. So bằng chứng hiện tại kết hợp lịch sử mới nhất cả khi không còn OPEN.
- [ ] ACTIVE mới tạo một Case SYSTEM. ACTIVE lặp chỉ cập nhật lastDetectedAt và metadata có thay đổi. CLEARED chỉ resolve đúng key khi policy cho phép. OBSOLETE chỉ cancel nhóm hết hiệu lực. Đóng tay lưu phiên bản đã xử lý, không mở lại cùng episode đến khi xác minh trạng thái phục hồi và lỗi mới. Thêm ca cùng timestamp khác trạng thái, yêu cầu đọc lại nguồn khi không thể sắp thứ tự.
- [ ] Gom cập nhật Case, summary B03 và timeline vào cùng transaction. Dùng conditional update, nếu xung đột E11000 đúng index thì kết thúc transaction lỗi rồi đọc lại trong transaction mới, retry hữu hạn. Không nuốt lỗi DB khác. Ghi actor SYSTEM hoặc account thực. Gửi notification và recheck sau commit, có key theo caseId và transition. Nếu callback trong transaction ngoài thì trả side effects cho caller chạy sau commit.
- [ ] Tách riêng đường user tạo MANUAL. Chặn client giả source, đổi key hoặc reason của SYSTEM. Giữ rule địa chỉ phải valid/override mới resolve. Chặn sửa Case đã đóng bằng điều kiện expectedStatus.
- [ ] Chạy lại đúng lệnh trên. PASS gồm test lặp, lỗi transaction, replay, đóng tay, tái phát, giao thoa hai shop. Mỗi lần chuyển trạng thái có đúng một timeline.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(order): reconcile system cases idempotently"`.

### B03 · Chặn theo phạm vi, vẫn cho phép sửa đúng lỗi

**Files**
- Sửa order/repositories/order.repository.js, order/services/orderCase.service.js, order/services/orderProductionRecheck.service.js, order/services/orderWorkflow.service.js, order/public.js
- Sửa production/services/productionTask.service.js và vendorSubmission/services/vendorSubmission.service.js
- Sửa order/models/orderWorkbenchProjection.model.js, order/services/orderWorkbenchProjection.service.js, order/dtos/orderWorkbenchProjection.dto.js, order/dtos/order.dto.js và customer/services/customerProjection.service.js
- Test — tests/order/services/autoCasePolicy.test.js, tests/order/services/orderWorkflow.service.test.js, tests/production/services/productionTask.service.test.js, tests/vendorSubmission/services/vendorSubmission.service.test.js

**Interfaces** — `summarizeCases(openCases)` và `blocksItem(summary,orderItemId)` ở autoCasePolicy.js. `order.public.assertCaseActionAllowed({orderId,orderItemId,vendorSubmissionId,action},authContext)` đọc lại blocker đúng scope.

- [ ] Viết test trước. Cảnh báo toàn đơn và blocker item A. Order cũ thiếu field phải giữ chặn cũ.

```js
const x = summarizeCases([
  { blocking:false, status:'OPEN' }, { blocking:true, status:'OPEN', orderItemId:'a' }
])
expect(x).toMatchObject({ openCaseCount:2, blockingCaseCount:1, hasOrderLevelBlock:false })
expect(blocksItem(x,'a')).toBe(true)
expect(blocksItem(x,'b')).toBe(false)
expect(blocksItem({ caseStatus:'OPEN' },'b')).toBe(true)
```

- [ ] Chạy `npm test -- autoCasePolicy orderWorkflow.service productionTask.service vendorSubmission.service orderWorkbenchProjection`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Đổi syncOrderCaseStatus để tổng hợp từ tất cả Case đang mở trong cùng session và khóa ghi trên order. Ghi summary ở order, projection và DTO. Với blocker không xác định được item, chặn cấp order. Dùng `hasBlockingCase == null` để nhận diện dữ liệu cũ. OPEN_CASE trong tab và bộ đếm vẫn bao gồm warning.
- [ ] Thay orderCaseBlockers và deriveOrderItemWorkflow bằng cùng quyết định qua order/public.js cho production. Recheck khi tập blocker thay đổi kể cả lúc tổng số bằng nhau, xóa blocker cũ đúng item. Chỉ mở task đã có khi chặn. Hết chặn cho phép recheck theo chính sách hiện tại. Không coi warning vendor là rủi ro do khách hàng.
- [ ] Thay hai điều kiện caseStatus trong retry và submitToVendor. Guard vẫn kiểm marketplace, quyền, trạng thái gửi, trùng đơn, stock. Xác nhận remediation bằng submission và actor thực. Chỉ bypass đúng R04–06 đang sửa. Khi retry quay lại READY rồi gửi tiếp, xác thực lại liên kết. R07 phải đối soát, không được bypass. Gọi trực tiếp submit thông thường vẫn bị chặn.
- [ ] Thêm test hai blocker A và B, cảnh báo còn lại sau khi đóng blocker cuối, đổi phạm vi, cập nhật projection, remap sai liên kết, retry khi đã gửi và khi có blocker address.
- [ ] Chạy lại đúng lệnh trên. PASS. Đơn chỉ có warning vẫn hiện ở OPEN_CASE và không kẹt production, retry hoặc submit.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "fix(order): separate case visibility from scoped fulfillment blocks"`.

### B04 · API đọc nhiều Case, filter và phân quyền

**Files**
- Sửa order/validators/order.validator.js, order/controllers/order.controller.js, order/repositories/orderCase.repository.js, order/dtos/orderCase.dto.js, order/services/orderCase.service.js và docs/order/ORDER_API.md
- Đối chiếu order/routes/index.js với quyền đọc, quản lý Case và ghi comment. Giữ nguyên URL.
- Test — tests/order/validators/order.validator.test.js, tests/order/repositories/orderCase.repository.test.js, tạo tests/order/autoCase.api.test.js

**Interfaces** — GET /api/orders/cases và chi tiết trả hợp đồng phần 4, list có items + pagination. `allowedActions` tính theo account, quyền shop và state từng dòng.

- [ ] Viết test trước. Chạy với shop giới hạn, user chỉ đọc, payload giả nguồn, false phải được giữ.

```js
const { value, error } = listOrderCasesQuerySchema.validate({ blocking:'false', minAgeHours:48 })
expect(error).toBeUndefined()
expect(value.blocking).toBe(false)
expect(createOrderCaseSchema.validate({ ...manualInput, source:'SYSTEM' }).error).toBeDefined()
```

- [ ] Chạy `npm test -- order.validator orderCase.repository autoCase.api`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Mở rộng validator và query theo spec. Kiểm tra boolean bằng !== undefined. Scope shop do server giao với điều kiện request. Tra vendor, hạn, order và item theo lô. Áp dụng đủ filter trước count và phân trang, sort có _id làm khóa phụ. Không populate từng dòng.
- [ ] Chỉ trả trường dữ liệu cần cho FE, có title, status, severity, firstDetectedAt, lastDetectedAt, resolvedAt, resolvedSource, actor được phép xem, action. Không lộ payload thô. Chuẩn hóa case type VENDOR_SUBMISSION. Dữ liệu cũ trả LEGACY và hiệu lực cũ.
- [ ] Xác minh quyền read-only, comment, manage và quyền riêng cho action. Đổi trạng thái đồng thời trả 409. Lưu fixture cũ/mới, lỗi và bộ lọc vào ORDER_API.md.
- [ ] Chạy lại đúng lệnh trên. PASS. Test trang 2, shop ngoài quyền không thấy cả tổng số, 403 khi thiếu quyền và 409 khi stale.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(order): expose scoped case summaries and filters"`.

### B05 · Địa chỉ, tài chính, hủy đơn và replacement

**Files**
- Sửa order/services/orderAddressValidation.service.js, order/services/amazonOrderStatus.service.js, order/services/etsyOrderStatus.service.js, order/services/orderReplacement.service.js, order/services/orderItemCancel.service.js, order/services/orderItemStatusTransition.service.js
- Sửa integration/externalOrderImport/services/postImportMappingProcessor.service.js, integration/externalOrderImport/sources/manualExcel/manualExcelImport.service.js, finance/services/financeImport.service.js, finance/scripts/repairExactOrderRefunds.js
- Test — tests/order/services/orderAddressValidation.service.test.js, tests/order/services/amazonOrderStatus.service.test.js, tests/order/services/etsyOrderStatus.service.test.js, tests/order/services/orderItemCancel.service.test.js, tests/order/services/orderReplacement.service.test.js, tests/finance/services/financeImport.service.test.js

**Interfaces** — R01–03, R15–16 đi qua `reconcileOrderCase`. Dùng trạng thái hiện tại trong DB và fingerprint địa chỉ đã có. Giữ retry import và cache.

- [ ] Viết test trước. Với cùng order có SYSTEM và MANUAL address, validate mới chỉ đóng SYSTEM đúng phiên bản. Thêm bảng test policy.

```js
expect(policyFor('ADDRESS_API_FAILED').autoResolve).toBe(true)
for (const code of ['REFUND','MARKETPLACE_CANCELLED']) {
  expect(policyFor(code).autoResolve).toBe(false)
}
expect(policyFor('REFUND').blocking).toBe(false)
expect(policyFor('MARKETPLACE_CANCELLED').blocking).toBe(true)
```

- [ ] Chạy `npm test -- orderAddressValidation amazonOrderStatus etsyOrderStatus orderItemCancel orderReplacement financeImport manualExcelImport`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Thay đường ensure/resolve theo type khi nhóm rule bật. Chuyển R03 → R01/R02 hoặc resolve khi valid. Override có actor và lý do. Callback địa chỉ cũ, non-US và NOT_CHECKED chưa hết retry không được tự resolve.
- [ ] Gắn R15, R16 tại các call site đang có. Order cancelled hoặc hủy item tạo tín hiệu OBSOLETE cho đúng phần hết nghĩa vụ, giữ refund, cancellation review và MANUAL. Không coi shipment bị hủy lẻ là toàn bộ order đã hủy.
- [ ] copyOpenCases chỉ sao chép Case liên quan đúng item theo spec, đánh giá SYSTEM theo trạng thái đích. Test không chép shipmentId cũ. Giữ nguyên các điều kiện không cho fulfillment đơn bị marketplace hủy.
- [ ] Chạy lại đúng lệnh trên. PASS gồm validate qua cache, override, API timeout rồi hồi phục, hủy một phần, refund còn mở, replacement.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(order): scope address resolution and preserve review cases"`.

### B06 · Lỗi gửi vendor và đối soát retry

**Files**
- Sửa vendorSubmission/services/vendorSubmission.service.js, vendorSubmission/repositories/vendorSubmission.repository.js, vendorSubmission/public.js
- Tạo vendorSubmission/services/submissionCaseSignals.js
- Test — tests/vendorSubmission/services/vendorSubmission.service.test.js và tạo tests/vendorSubmission/services/submissionCaseSignals.test.js

**Interfaces** — `submissionReason({status,outOfStock,selectionChanged}) → string | null`. Null chỉ là không có lỗi xác định, không tự resolve. R04–07 chỉ đổi sau transition đã lưu.

- [ ] Viết test trước. Phân biệt vendor từ chối với kết quả mơ hồ. Test retry đúng và sai submission.

```js
expect(submissionReason({status:'FAILED',outOfStock:true})).toBe('VENDOR_OUT_OF_STOCK')
expect(submissionReason({status:'FAILED'})).toBe('VENDOR_SUBMIT_FAILED')
expect(submissionReason({status:'NEEDS_REVIEW'})).toBe('VENDOR_NEEDS_REVIEW')
expect(submissionReason({status:'READY',selectionChanged:true})).toBe('VENDOR_SELECTION_CHANGED')
expect(submissionReason({status:'READY'})).toBeNull()
```

- [ ] Chạy `npm test -- vendorSubmission.service submissionCaseSignals`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Nối openVendorFailureCase, dispatch QC, quarantine/recovery, failure của bundle và hoàn tất import Merchize. Nếu timeout chưa biết vendor đã nhận hay chưa, chờ đối soát. Mỗi thành viên bundle lưu đúng liên kết. Đảm bảo cùng lỗi không ghi cả đường cũ lẫn đường mới.
- [ ] Khi chuyển sang SUBMITTED, đọc lại ID, vendor, orderItemId và thế hệ gửi. Chỉ gỡ đúng lỗi của cùng submission hoặc bản thay thế được xác minh, không gỡ ở READY. Remap không có liên kết chắc chắn trả REVIEW.
- [ ] Test callback cũ của vendor A sau remap B, nhiều item cùng vendor, điều kiện stock và permission. Mô phỏng một lần tạo đơn và lần retry bị dedupe.
- [ ] Chạy lại đúng lệnh trên. PASS. Không có đường nới quyền khi thao tác thất bại, không thêm lượt gửi vendor do chạy đối soát.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(vendor-submission): reconcile scoped dispatch failures"`.

### B07 · Phân loại trạng thái vendor và carrier

**Files**
- Sửa shipment/services/vendorTrackingNormalizer.service.js, shipment/services/vendorTrackingAdapters/mangotee.adapter.js, shipment/services/shipment.service.js, shipment/services/shipmentWebhook.service.js
- Sửa shipment/models/vendorTrackingPoll.model.js, shipment/repositories/vendorTrackingPoll.repository.js và shipment/workers/vendorTracking.worker.js. Tạo shipment/services/trackingCaseSignals.js
- Test — Tạo tests/shipment/services/trackingCaseSignals.test.js. Sửa tests/shipment/services/shipment.service.test.js, tests/shipment/services/shipmentWebhook.service.test.js, tests/shipment/workers/vendorTracking.worker.test.js

**Interfaces** — `vendorIssue({vendorStatus,productionStatus,reasonCode})` trả mã R08/R09 hoặc null. Lưu trạng thái chuẩn hóa, mã lỗi an toàn và thời điểm bằng chứng cùng poll. R14 thuộc shipment. Không dùng dữ liệu thô để render.

- [ ] Viết test trước. Đưa fixture vendor qua adapter thật với fetch mock. Test ON_HOLD không có tracking và lỗi sản xuất cùng xuất hiện.

```js
const hold = {vendorStatus:'ON_HOLD',productionStatus:'pending',reasonCode:'ORM1_FACTORY_CAPACITY_FULL'}
expect(vendorIssue(hold)).toBe('VENDOR_ON_HOLD')
expect(vendorIssue({...hold,productionStatus:'failed'})).toBe('VENDOR_PRODUCTION_FAILED')
expect(vendorIssue({vendorStatus:'READY_TO_SHIP'})).toBeNull()
expect(vendorIssue({vendorStatus:'UNKNOWN'})).toBeNull()
```

- [ ] Chạy `npm test -- trackingCaseSignals shipment.service shipmentWebhook.service vendorTracking.worker vendorTrackingPoll`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Map trạng thái qua adapter và normalizer dùng chung. Với MangoTee đọc production_status và error.reason_code. Chỉ giữ mã được phép. READY_TO_SHIP + PENDING không đủ kết luận production failed. Không tự suy “đã phục hồi” từ null.
- [ ] Gọi sau kiểm tra danh tính, chữ ký webhook, quyền lease, trạng thái order, trước nhánh TRACKING_NOT_FOUND trả sớm. Lưu đủ dữ kiện cho replay pendingUpdate. Với webhook thiếu mã, bảo đảm signal vẫn đi qua đường đã xác thực. Worker và webhook chung một policy. Không thay đổi lịch polling SHIPPED.
- [ ] Đối chiếu phiên bản trước gỡ. Khi order đã hủy bỏ qua poll cũ. Mở R14 đúng kiện khi có exception đã chuẩn hóa, gỡ khi có bằng chứng vận chuyển trở lại. Cấm tự đóng bằng nhãn, status rỗng, 429, timeout hoặc carrier khác.
- [ ] Chạy lại đúng lệnh trên. PASS. Hai nguồn cùng sự cố có một Case. Mất lease không ghi, callback lặp không gửi thêm thông báo.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(shipment): reconcile vendor holds and carrier exceptions"`.

### B08 · Hai mốc tracking và dữ liệu thiếu

**Files**
- Sửa order/services/orderTrackingDeadlineScanner.service.js, order/repositories/order.repository.js, shipment/services/shipment.service.js, shipment/public.js, shipment/repositories/shipment.repository.js
- Tạo shipment/services/trackingCasePolicy.js. Sử dụng shipment/services/amazonCarrierNormalization.service.js và vendorSubmission/public.js để lấy dữ liệu đúng ranh giới.
- Test — tests/order/orderTrackingDeadlineScanner.test.js và tạo tests/shipment/services/trackingCasePolicy.test.js

**Interfaces** — `missingTrackingReasons({submittedAt,shipByDate,validTracking,eligible},now) → string[]`. Scan sau submit độc lập scan Ship By, không dựa vào recipient hay trạng thái đã gửi notification.

- [ ] Viết test trước. Dùng milliseconds UTC và hai deadline khác nhau, kể cả order chưa submit.

```js
const start = new Date('2026-12-01T00:00:00Z')
const f = {submittedAt:start,shipByDate:new Date(+start+49*3600000),eligible:true,validTracking:false}
const at = ms => missingTrackingReasons(f,new Date(+start+ms))
expect(at(48*3600000-1)).toEqual([])
expect(at(48*3600000)).toEqual(['TRACKING_DELAYED'])
expect(at(49*3600000)).toEqual(['TRACKING_DELAYED','SHIP_BY_OVERDUE'])
expect(missingTrackingReasons({...f,submittedAt:null},f.shipByDate)).toEqual(['SHIP_BY_OVERDUE'])
expect(missingTrackingReasons({...f,validTracking:true},f.shipByDate)).toEqual([])
```

- [ ] Chạy `npm test -- trackingCasePolicy orderTrackingDeadlineScanner amazonCarrierNormalization shipment.service`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Bổ sung truy vấn phân trang theo deadline + _id cho đơn còn nghĩa vụ và submission đã đủ 48 giờ. Không tái dùng cutoff “sắp tới hạn” làm tuổi submit. Với đơn chưa có shipment, dùng scope ổn định theo spec. Tách scan Case khỏi nhánh return sớm khi không có người nhận.
- [ ] Đặt evaluate tại updateTracking, applyTrackingUpdate, cập nhật trạng thái và scanner. Trường hợp nhiều kiện, xác nhận mapping trước chuyển scope, recompute toàn bộ kiện liên quan trong một transaction. Chỉ clear cảnh báo đã đủ bằng chứng, giữ các cảnh báo khác.
- [ ] R12 dùng normalize/validate đã có và field fallback theo từng kênh. Tracking hợp lệ thiếu carrier có thể hết R10/R11 nhưng mở R12. Mã sai không gỡ trễ đang mở. Bỏ qua order hủy, giao xong, refund hết nghĩa vụ. Không gọi service có tác dụng submit/upload để lấy preview.
- [ ] Chạy lại đúng lệnh trên. PASS các ca ranh giới 1 ms, thay hạn, không có assignee, split shipment và tracking đến từ webhook. Không thêm cuộc gọi ra ngoài.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(shipment): evaluate tracking deadlines per fulfillment scope"`.

### B09 · Upload Amazon theo kết quả từng kiện

**Files**
- Sửa integration/amazonTrackingSubmission/services/amazonTrackingSubmission.service.js. Tái sử dụng integration/amazonTrackingSubmission/services/amazonTrackingReport.js
- Test — integration/amazonTrackingSubmission/__tests__/amazonTrackingSubmission.service.test.js dưới src/modules và tạo src/modules/integration/amazonTrackingSubmission/__tests__/uploadCaseSignal.test.js

**Interfaces** — Sau markTerminal và failSubmissionByCommandId, chuyển `getAmazonTrackingOutcomes` + `getShipmentOutcomes` sang tín hiệu R13 cho shipment khớp đã lưu. Tạo `uploadSignal(outcome)` trong integration/amazonTrackingSubmission/services/uploadCaseSignal.js.

- [ ] Viết test trước. Batch hỗn hợp, lỗi không chỉ ra dòng, báo cáo thiếu, thành công thủ công, retry có phản hồi cũ.

```js
const { uploadSignal } = require('../services/uploadCaseSignal')
expect(uploadSignal('FAILED')).toBe('ACTIVE')
expect(uploadSignal('CONFIRMED')).toBe('CLEARED')
for (const state of ['PENDING','UNREPORTED','SUCCEEDED',undefined]) {
  expect(uploadSignal(state)).toBe('UNKNOWN')
}
```

- [ ] Chạy `npm test -- amazonTrackingSubmission amazonTrackingReport uploadCaseSignal`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Đối chiếu order, item, tracking, carrier và shipment của snapshot. Chỉ gỡ khi mọi dòng tương ứng đã được xác nhận và generation không cũ. Kết quả một phần không làm thay đổi các dòng chưa rõ.
- [ ] Lỗi gửi cuối cùng có mapping chắc chắn tạo R13, không khẳng định Amazon từ chối nếu mạng lỗi mơ hồ. Tách lỗi vận hành theo batch cần review. Không tự resolve từ updateManualStatus. Test preview/list không gây side effect và không thay đổi xác nhận, ngày Pacific hay lịch.
- [ ] Chạy lại đúng lệnh trên. PASS. Một batch có cả thành công và lỗi chỉ tạo Case cho kiện xác định lỗi.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(integration): reconcile amazon upload cases by shipment"`.

### B10 · Đối soát, chống mở lại và vận hành

**Files**
- Tạo order/services/autoCaseReconciliation.service.js, order/repositories/autoCaseScan.repository.js. Sửa order/public.js, src/runtime/schedulers.js và src/config/index.js
- Test — Tạo tests/order/services/autoCaseReconciliation.test.js

**Interfaces** — `runAutoCaseScan({mode,shopId,limit,cursor,now,runId}) → {nextCursor,counts}`. Mode hiệu lực là mức thấp hơn giữa config và yêu cầu. Entry point mặc định off.

- [ ] Viết test trước. Inject repository giả, fake timer và spy writer/notify. Test trùng lịch, resume sau lỗi và shadow không ghi.

```js
const page = await runAutoCaseScan({mode:'shadow',shopId,limit:2,cursor:null,now,runId:'audit-1'})
expect(page.counts.wouldOpen).toBe(2)
expect(page.nextCursor).toBeTruthy()
expect(writeCase).not.toHaveBeenCalled()
expect(notify).not.toHaveBeenCalled()
```

- [ ] Chạy `npm test -- autoCaseReconciliation autoCase.persistence orderTrackingDeadlineScanner`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Thêm `AUTO_CASE_MODE` nhận `off`, `shadow` hoặc `live` và allowlist nhóm, shop trong config, mặc định off. Các luồng đã có như địa chỉ vẫn hoạt động ở off/shadow. Chỉ một writer cho một nhóm. Khi quay lại off tránh để resolver theo type cũ đóng nhầm SYSTEM hoặc MANUAL.
- [ ] Tái sử dụng distributed lock + lifecycle scheduler của repo. Job 60 phút quét có cursor ổn định cả Case mở cần gỡ và entity đủ điều kiện thiếu Case. Dùng dữ liệu đã lưu, không gọi API ngoài. Khi tín hiệu hold chưa được lưu hoặc thiếu bằng chứng, trả REVIEW. Tách khỏi vòng 15 phút B08. Dừng an toàn khi shutdown hoặc mất lock.
- [ ] Ghi số lượng opened/refreshed/resolved/cancelled/review, độ trễ, trùng bị chặn, lỗi, số item bị block sai. Chỉ notification khi chuyển trạng thái, tắt notification hàng loạt lúc backfill. Sự cố Case sau một vendor submit thành công không được kích hoạt gửi lại.
- [ ] Chạy lại đúng lệnh trên. PASS, chạy hai lần cùng snapshot không tạo Case hay notification thứ hai. Restart tiếp tục đúng cursor.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "feat(order): reconcile case state with bounded scheduled scans"`.

### B11 · Di trú, báo cáo và rollback chọn lọc

**Files**
- Tạo order/scripts/backfillAutoCases.js, order/scripts/planAutoCaseRollback.js và docs/order/AUTO_CASE_RUNBOOK.md. Sử dụng index script ở B01.
- Test — Tạo tests/order/scripts/backfillAutoCases.test.js

**Interfaces** — CLI mặc định read-only. Tham số `--shop, --run-id, --limit, --cursor, --dry-run, --apply, --manifest`. Kế hoạch rollback chỉ xuất chênh lệch. Không có lệnh xóa lịch sử.

- [ ] Viết test trước. Fixture gồm LEGACY thiếu nguồn, SYSTEM, MANUAL cùng loại, hai shipment, order đã hủy và dữ liệu đã thay đổi sau dry-run.

```js
expect(plan.legacyReview).toContain(legacyId)
expect(plan.wouldResolve).not.toContain(manualId)
expect(plan.wouldCancel).not.toContain(refundId)
expect(secondRun.created).toBe(0)
expect(secondRun.notifications).toBe(0)
expect(changedAfterPreview.skipped).toContain(staleId)
```

- [ ] Chạy `npm test -- backfillAutoCases autoCase.persistence orderWorkbenchProjection`. Xác nhận thất bại đúng hành vi hoặc thiếu export mới, không phải do lỗi môi trường.
- [ ] Tạo manifest chỉ chứa ID nội bộ, loại, scope, hành động, lý do, version, hash và runId. Báo riêng thay đổi blocker, nhiều item, lịch sử nguồn không chắc chắn, khóa trùng. Không suy SYSTEM từ title. Không tự sửa Case cũ mơ hồ. Chỉ số hóa summary của tất cả order còn Case.
- [ ] Chạy dry-run ở develop bằng `node src/modules/order/scripts/backfillAutoCases.js --dry-run --shop 660000000000000000000002 --run-id qa-01 --limit 100` với shop fixture. Ở production đọc đúng môi trường, định danh DB không lộ URI, lấy snapshot mới và trình tác động để duyệt trước khi ghi.
- [ ] Apply chỉ nhận manifest đã duyệt, kiểm tra lại version, lock từng shop, phân trang, runId, không gọi vendor/Amazon. Rebuild projection, chỉ recheck production khi blocker đổi. So với dry-run và chạy lại. Rollback lập danh sách record do run tạo, bỏ qua Case đã có tương tác mới. Đảo thay đổi bằng transition có audit sau khi được duyệt.
- [ ] Chạy lại đúng lệnh trên. PASS. Chạy hai lần không phát sinh thay đổi mới, sai môi trường hoặc manifest phải từ chối.
- [ ] Kiểm tra `git diff --check`, `git diff`, stage đúng các file của task và xem `git diff --cached`. Commit dự kiến `git commit -m "chore(order): add auditable auto case migration and rollback report"`.

## Checkpoint phát hành và nghiệm thu

- [ ] So diff với origin/develop. Chạy `node --check` trên JS đã sửa, `npm test -- architecture orderCase autoCase trackingCase shipment vendorSubmission orderWorkflow productionTask amazonTrackingSubmission financeImport`, rồi `npm test` cho thay đổi xuyên module. Chạy Redis test bằng Redis cô lập. Ghi rõ suite skip, không tuyên bố toàn bộ xanh nếu còn thiếu.
- [ ] Mở PR draft từng đợt, kiểm tra CI trên SHA cuối cùng, đối chiếu artifact theo `.github/CI.md`. Chỉ promote develop → main khi có yêu cầu. Bản đọc BE phải sẵn sàng trước FE, cả hai sẵn sàng trước khi bật ghi cảnh báo.
- [ ] Trên develop chạy E2E của FE cho R04 + R01, hold → production, quá 48 giờ, overdue, partial Amazon và Case tay. Kiểm tra SLA scanner không gửi trùng. Không kích hoạt gửi vendor thật hoặc Amazon thật.
- [ ] Sau phê duyệt, tạo index, chuẩn hóa summary, shadow một vòng deadline và ít nhất một vòng đối soát. Kiểm tra query plan, tỷ lệ duplicate, chậm job và danh sách review. Canary một shop, kiểm R08–14 trước, chuyển từng nhóm writer cũ sang mới khi đã phân loại an toàn. Không dùng danh sách 119 đơn cũ thay cho snapshot hiện tại.
- [ ] Dừng writer ngay nếu sai shop, đóng nhầm MANUAL/LEGACY, ghi trùng, block warning, bỏ qua blocker độc lập hoặc phát sinh outbound ngoài dự kiến. Giữ consumer đọc mới. Không dùng rollback code cũ khi còn cảnh báo OPEN. Xác minh API health, worker, scheduler và đối chiếu summary/Case thực trước báo cáo.

### Traceability

| Yêu cầu | Task | Bằng chứng |
|---|---|---|
| Nguồn, chống trùng, actor, RBAC | B01–04 | Mongo race, API 403/409, dữ liệu legacy |
| R01–03, R15–16 | B05 | validation cache, refund, hủy và replacement |
| R04–07 | B03, B06 | retry hợp lệ, giữ chặn độc lập |
| R08–09, R14 | B07 | adapter + webhook + worker replay |
| R10–12 | B08 | UTC, từng kiện, trước/sau thiếu trường |
| R13 | B09 | báo cáo cấp dòng và phản hồi muộn |
| Reconcile và migration | B10–11 | shadow không ghi, resume và rollback theo run |
