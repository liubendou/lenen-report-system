# 更新日志

所有对外变更记录在此文件。格式参考 Keep a Changelog；版本号：主.次.修订。

## [5.0.0] - 2026-12-25 · 学员自定义字段引擎、新表头直导与流水线专岗协同

### 重大升级
- **数据库 `user_version = 20 → 21` 无损迁移**：`students` 新增 `orig_major`（原专业）、`lodging`（是否住宿：`住宿`/`走读`）、`room_type`（意向房型）、`lodging_fee_target`（目标住宿费）、`face_deposit`（面授定金）、`face_audit`（面授审查）与 `extra_json`（自定义字段键值 JSON）；`classes` 新增 `class_code`（班级编码）；`dorms` 新增 `room_type`（房间户型）；新增 `student_fields` 字段定义表并预置 **18 项内置字段**（15 导入阶段 + 3 报到阶段）
- **学员自定义字段管理引擎（`GET /api/student-fields`、`POST /api/student-fields/save|delete`）**：支持对所有内置字段在线修改显示名称、下拉选项与必填/选填/关闭规则（`name`/`sex` 禁关闭，内置字段禁删），支持动态增删 `cf_*` 文本/单选自定义字段；导入、建档、报到采集、学生档案抽屉与 `GET /api/export/camp-roster` 总表导出全链路动态联动，模板（`GET /api/students/template`）升级为纯导入 20 列含「住宿+走读」双示例行
- **真实双行合并表头零修改直导**：`lib/xlsxmini.js` 与 `POST /api/students/import` 全面支持 `住宿费 → 房型/金额`（正反列序均兼容）、`学费（已交清/末交清）`、`是否住宿（住宿/走读）`、`面授定金`、`面授审查（定金住宿费已交/定金住宿费末交）` 错别字自动容错归一化及底部纯说明/备注行自动跳过，导入时自动同步 `fee_state` 学费与住宿费初始状态
- **报到学费硬拦截 + 自动生成报到号（`report_no`）**：新增 `tuition_gate_checkin`（默认 `'1'`），未交清学费办理报到返回 `400 TUITION_UNPAID`，无 `fee.override` 强传 `override_fee` 返回 `403`，仅授权人填特批原因或财务收齐学费后可放行；报到专岗自动按 `class_code + 3位顺编 + 姓名首字`（如 `LC01001张`）补发报到号，已有 `report_no` 原样保留；报到工作台精简聚焦核心步骤，移除嵌入式财务缴费表单与未缴直跳
- **财务欠费专岗队列 + 住宿/走读分流 + 房型精准匹配**：`GET /api/fees`（含别名 `/api/fees/list`）新增 `arrears_summary` 统计与 5 态欠费筛选（`arrears`/`arrears_tuition`/`arrears_lodging`/`paid`/`all`）；走读生免住宿费（`lodging_exempt`），`fee_ok` 自动豁免住宿费且禁分宿舍（`400 WALKIN_NO_DORM`）；住宿生欠住宿费允许报到但拦截分宿（`400 LODGING_FEE_UNPAID`），财务登记住宿费已缴自动联动 `face_audit` 为「定金住宿费已交」；宿舍管理支持 `room_type` 标注与筛选，`dorm/quick-assign`/`dorm/auto` 精准匹配同房型，手动跨户型分宿/调换返回 `409 ROOM_TYPE_MISMATCH`，二次确认传 `allow_room_type_mismatch: true` 放行并落盘 `dorm.room_type_mismatch` 审计
- **前端体验与工程验收**：`students.js` 新增「字段设置」管理弹窗；`campuses_classes.js` 支持班级编码维护；`fees.js` 升级欠费待办 KPI 与 5 筛选条；`checkin.js` / `student_drawer.js` / `dorms.js` / `dorm_builder.js` / `style.css` 同步升级并严守亮/暗双主题、零 `.innerHTML` 与 `390px` 移动端适配；版本与资源戳升级至 `5.0.0` / `?v=45`；新增 `test/v5-custom-fields-pipeline-regression.js` 并接入 `test/run-all.js`（15 大套件）

## [4.5.1] - 2026-12-25 · 盲审安全与一致性全面加固

### 安全加固
- **高强随机初始密码**：新增/导入员工与密码重置改用 12 位加密随机强密码（替换原手机号后 6 位弱口令），严格校验 `must_change` 强制首登改密
- **防点击劫持与反代理信任收敛**：默认响应头启用 `X-Frame-Options: DENY` 与 CSP `frame-ancestors 'none'`（兼容显式配置覆盖）；反向代理仅在受信链路下采信 `X-Forwarded-For`；Webhook 目标地址默认阻断本机与私网 SSRF（测试环境通过 `LENEN_ALLOW_LOCAL_WEBHOOK=1` 放行）
- **下载安全与 XSS/公式注入防线**：所有 CSV/XLSX 导出单元格严格防前导空白/换行变体公式注入；全量前端严守零 `.innerHTML` 与无不安全存储

### 一致性与测试
- **接口边界与并发一致性修复**：收紧离校/宿舍/教室/权限越权边界，修复导入与并发状态更新竞态问题；新增 `test/v4-5-1-blind-review-regression.js` 专项回归套件（21 项断言）并接入 `test/run-all.js`

## [4.5.0] - 2026-12-24 · 教室按学校指定列排座与损坏/墙体缺座双态升级

### 新增与升级
- **按学校指定列排座模型（零迁移复用 `classrooms.zones_json`）**：`parseZones` 扩展每组为 `{ name, color, school, cols }`（去重排序、范围校验、同列重叠保护）；`POST /api/classroom/seats/batch-update` 支持整列自动绑定/移除同步 `seat.zone`，并新增 `'col_tb'`（按列从前到后）重编号模式；`GET /api/classroom/layout` 增量返回 `col_schools`（列→学校映射）、`schools`（各校总数/已排/待排/指定列/空座）与 `stats`（`seat`/`occupied`/`free`/`broken`/`wall`/`aisle`/`disabled`）
- **损坏不可用（`broken`）与墙体/无此座（`wall`）双态区分**：`SEAT_STATUSES` 扩充至 `seat | aisle | broken | wall | disabled`（100% 兼容旧 `disabled`）；仅 `'seat'` 计入 `capacity`、参与自动重编号与排座；`GET /api/classrooms` 补返 `broken_count`/`wall_count`；`POST /api/seat/assign` 针对不同非可用态返回精准中文拒绝提示；亮/暗双主题与横向 A4 打印表（`printClassroomSeatChart`）同步区分斜纹坏座与建筑墙块
- **一键按学校指定列自动排座（`POST /api/classroom/auto-seat`，`mode: 'by_school_cols'`）**：严格按报名先后（`signup_at → 四项必缴缴清时间 → created_at`）跳过坏座/墙体/过道从前往后落座；支持 `dry_run` 预览并返回 `by_school` 与 `unmatched_by_school`、`fallback_public`（仅用公共列空座，绝不侵占其他学校专属列）、`only_paid`（计数 `skipped_unpaid`）与 `seat_order: 'front_to_back' | 'col_front_to_back'`；完整保留默认 `zone` 模式并兼容可选 `cols` 过滤
- **前端排座工作台与报到页升级**：`public/js/pages/classrooms.js` 全面升级为老师统一分配座位文案、5 态编排画笔、`.school-col-bar` 余缺指示条、列头 `.seat-col-head` 一键绑列、双模式自动排座弹窗与跨学校列手动落座二次确认；`public/js/pages/checkin.js` Step 4 升级为「分配教室座位」并实现 3 级智能推荐空座（本校指定列 → 公共列 → 其他兜底）；版本与资源戳升级至 `4.5.0` / `?v=43`；新增 `test/v4-school-seating-regression.js` 并接入 `test/run-all.js`（13 大套件）

## [4.4.1] - 2026-12-24 · 盲测全量安全、状态机与体验加固

### 安全与权限隔离
- **未登录/低权敏感配置脱敏**：`GET /api/me` 未登录剔除全部 `sms_*` 配置；`GET /api/settings` 仅 `_system`/`sms.send`/`admin.settings` 可见 `sms_*`；`GET /api/classes` 无管理权隐藏 `teachers` 名录；`GET /api/dash` `dorms` 统计叠加 `dormScopeSql`；`GET /api/students` `classes` 下拉按用户范围过滤；`GET /api/classrooms`/`sms/logs`/`office/list`/`watercards/list` 移除宽松 `student.view` 回退；`GET /api/export/dorm-sheet` 超范围 `key_holder_name` 脱敏为「他班学员」
- **全链路三维隔离加固**：`POST /api/checkin/confirm` 禁用 `campus || undefined` 并强制范围校验；物资/教材目录与出入库流水（含无学生记录）、`report/supplies`、`export/bedding-summary`、`fee-presets`、`scores/import`、`report/attendance`、`scores/list`/`report/scores` 的 `exams` 下拉、`dorm/floors`、`dorm/assign`（新旧宿舍）、`dorm/key/action`、维修（`repairInScope` 与删除收紧）、问题（`inScope`）及 `GET /api/media`（按模块细粒度读权）全部完成跨校区/跨楼栋/跨班级隔离
- **数据完整性与防孤儿**：`POST /api/student/edit` 与 `batch-class` 拦截入住班级专属宿舍跨班调班（400）；`student/delete` 补查 `issues`/`att_report_items`/`water_card_logs` 引用（400）；`patrols/task/delete` 有关联日志拦截 400；`classes/delete` 拦截已绑宿舍/教室（400）；`campuses/save` 改名与 `classes/save` 改名级联 `positions.scope` 及 `issues`/`att_reports`；`dorms/save` 缩床防隐身（`beds >= MAX(bed_no)`）

### 状态机、金额门禁与导入加固
- **已离校与缴费门禁闭环**：物资/教材发放与修正、考勤补录、缴费修改（`fees/set` 与 `batch-set`）全部拦截 `已离校` 学员（400）；`POST /api/dorm/swap` 单边空床与 `POST /api/seat/assign` 统一接入 `fee_gate_strict` 缴费门禁（`FEE_UNPAID` + `fee.override` 特批）；`parseMoney`、`fees/*`、`depart/inspect`、`depart/refund`、`office/save` 严禁负数/`NaN` 金额或库存，`depart/refund` 强校验 `refund <= Math.max(0, cap - totalDeduct)`；`dorm/key/action` 拦截非法状态跃迁（`idle→lost`/`lost→return`）
- **离校快照与导入清洗**：`depart/list` 办结记录返回快照级 `key_status` 与 `has_signature`；`lib/xlsxmini.js` 剥离 Excel `<rPh>` 东亚注音与 XML 1.0 非法控制字符并扩充双行表头关键词；`students/import` 归一化 `YYYY/M/D`/`YYYY.M.D`/Excel 序列号日期，空 `signup_at` 保持 `''` 不再回填 `now()`；巡查统计与日期过滤改为北京时间 `+8 hours`，各报表与筛选接口非法日期返回 `400`

### 前端体验与修复
- **弹窗清理与 CSP**：`api.js` 新增 `closeAllOverlays()` 在 401 退回登录时自动清理残留弹窗/抽屉/灯箱；`fx.js` 绕开 `confetti.esm.mjs` 默认 Blob Worker 消除 CSP 报错；`main.js` 监听 `max-width: 860px` 缩放自动收起侧栏
- **页面与移动端优化**：`departure.js` 增加手写签字非空校验 +「已纸质签字存档」兜底并显示快照钥匙/签字状态；`classrooms.js` 区分过道/区域行头涂刷、`fmtDT` 格式化报名时间并接入 `FEE_UNPAID` 特批；`attendance_leaves.js` 隐藏无权「请假销假」页签、默认落地「考勤上报」、窄屏 `.tbl-wrap` 横滚与「未到校」角标；`checkin.js` Step 4 接入选座门禁；`students.js`/`student_drawer.js` 无缴费权隐藏缴费信息；`post_ops.js` 巡查日期默认置空与删除按钮收紧；`inventory_office_water.js` 空闲水卡发放时间显示 `—`；`dash.js` 零学员空状态修复；`style.css` 优化灯箱居中、窄屏 Toast 防重叠、暗黑签字画布与表格滚动；新增 `test/v4-blind-hardening-regression.js` 并接入 `test/run-all.js`（12 大套件）

## [4.4.0] - 2026-12-23 · 乐恩办公系统 Phase 4

### 新增与升级
- **磁盘媒体引擎（`lib/media.js`、`public/js/photo_uploader.js`）**：零依赖图片落盘 `${DATA_DIR}/uploads/YYYY-MM/<uuid>.<ext>`，严格校验 JPEG/PNG/WebP 魔数并拒收 SVG/HTML，单张上限 600KB，严格 `path.resolve` 防路径穿越；`GET /api/media?id=` 强制鉴权、校区隔离与 `ETag`/`304`/`private, no-cache`/`nosniff`；前端直调后置摄像头、Canvas 自动等比压缩至 `<= 1280px` / JPEG `0.75`，支持缩略图与大图预览灯箱
- **后期管理工作台（`#ops`，`public/js/pages/post_ops.js`）**：收口整合 4 页签工作台（`维修管理 | 巡查记录 | 问题上报 | 离校办理`），保留 `#departure` 历史别名路由；**维修管理**（`/api/repairs/list|report|hold|complete|delete`）：支持关联宿舍/教室/公共区、`hold` 必填暂缓原因、`complete` **强制上传完工照**并记 `fixed_by/fixed_at`；**巡查记录**（`/api/patrols/list|task/save|task/delete|log/submit`）：支持排班分配、**强制现场拍照打卡**（后端写入登录人信息并自动完任务）、异常一键同事务转报维修单或问题单；**问题上报**（`/api/issues/list|report|update|delete`）：关联学员自动带出校区/班级/宿舍，支持指派/跟进/结案与跨校区 403 隔离
- **学员考勤上报与 3 页签整合（`#attendance`，`public/js/pages/attendance_leaves.js`）**：整合 `刷卡打卡 | 考勤上报 | 请假销假` 3 页签并保留 `#leaves` 兼容别名；新增 `/api/att-reports/roster|submit|list`：支持 5 时段（`早自习 | 上午 | 下午 | 晚自习 | 查寝`）、自动预标当日有效请假、拦非本班学员 400、其余默认出勤、幂等 upsert 修改与异常明细回显；前端 5 秒极速点名网格适配亮/暗双主题与 `390px` 触控热区
- **导航收口、徽标总览与角色模板**：侧栏精简为 **4 组 17 项**，移动端底栏按外勤/管理角色自适应；新增 `image`/`map-pin`/`clipboard-check`/`pause-circle`/`flag` 5 个 Lucide SVG 图标；`ROLE_PRESETS` 新增「维修师傅」「校园巡查员」「后期主管」3 套模板；`GET /api/badges` 与 `GET /api/dash` `queues` 增量返回 `openRepairs`/`pendingPatrols`/`openIssues`/`opsTotal`；校区列表计数、改名与 `force_clear` 删除完整级联 6 张新表
- **数据库 `user_version = 19 → 20` 与 42 项权限**：`GROUPS` 新增「后期管理」（共 **13 组 / 42 项权限**，新增 `att.report`/`repair.report`/`repair.handle`/`patrol.assign`/`patrol.record`/`issue.report`/`issue.handle`），老岗位平滑补权（`dorm.manage`/`student.edit`/`att.manual`），校长自动同步全量 42 项权限；版本与资源戳升级至 `4.4.0` / `?v=41`；新增 `test/v4-phase4-regression.js` 并接入 `test/run-all.js`（11 大套件）

## [4.3.0] - 2026-12-23 · 乐恩办公系统 Phase 3

### 新增与升级
- **统一库管中心（`#inventory`，`public/js/pages/inventory_office_water.js`）**：将原 `宿舍物资` 与 `教材发书` 合并为一级菜单「库管中心」4 页签工作台（`宿舍物资 | 教材发书 | 办公借还 | 水卡库`），并保留 `#supplies` / `#books` 历史别名路由无缝兼容；页签切换与离开页面时严格清理 SSE 订阅与异步竞态
- **办公物资借还台账（`lib/routes_inventory.js`）**：新增 `office_supplies`、`office_loans`、`office_logs` 及 `GET/POST /api/office/list|save|stock|delete|borrow|return`；按校区隔离（越界 403）、同名 409、负库存/超借 400、在借防删 400；支持在职员工下拉或手填借用人、醒目「当前在借清单」卡片、全额/部分归还自动回增库存并记录完整流水
- **水卡库与 ID 读卡器直刷采集**：新增 `water_cards`（含部分唯一索引 `idx_wcard_stu_issued` 防一人多卡）、`water_card_logs` 及 `GET/POST /api/watercards/list|batch-add|issue|return|status|delete`；支持批量连刷入库（去重/非法卡号过滤，1-500 张）、报到「登记水卡」步骤（`Alt+1~8`）聚焦读卡框一刷自动建卡并绑定、缴费门禁与 `fee.override` 特批、同生防双卡 409、跨校区拦截 400、原子挂失补卡（`replace`）、恢复权限校验（`watercard.manage`）、在持禁删 400；水卡列表与日志全程脱敏不返回明文身份证
- **全链路联动与打印导出**：学员搜索（`GET /api/students?q=`）与 `checkin/lookup` 均支持水卡号直查；在持水卡禁换校区（`edit`/`batch-assign`/`import`）、禁删生与禁撤销报到（400）；`depart/refund` 办结离校自动退卡回库并广播 `watercards`；`export/camp-roster` 与 `printCampRoster` 补充 `水卡号` 列，收费/报到回执单同步打印 `水卡编号`；校区卡片新增 `office_count`/`watercard_count`，改名/删校区（`force_clear`）级联同步 5 张新表
- **数据库 `user_version = 18 → 19` 与 35 项权限**：`GROUPS` 新增「办公与水卡」（共 **12 组 / 35 项权限**，新增 `office.manage`/`office.loan`/`watercard.manage`/`watercard.issue`），老非系统岗位平滑补权（`supply.record` 补齐 4 项，`student.edit` 补 `watercard.issue`），校长自动同步全量 35 项权限；版本与资源戳升级至 `4.3.0` / `?v=40`；新增 `test/v4-phase3-regression.js` 并接入 `test/run-all.js`（10 大套件）

## [4.2.0] - 2026-12-23 · 乐恩办公系统 Phase 2B

### 新增与升级
- **教室座位影院式选座与画笔编排（`#classrooms`）**：新增 `classrooms`、`classroom_seats`、`seat_assign`（含部分唯一索引防重复占座/一人多座）与 `lib/routes_classrooms.js`；支持 `rows×cols` 建教室、画笔式编排过道/柱子/不可用/彩色区域（`seats/batch-update` 支持 `row_lr`/`row_snake`/`zone_row` 自动重编座号与在座防误改）、双视角切换（学生讲台在上 / 老师讲台在下）与横向 A4 座位表原样打印（`printClassroomSeatChart`）
- **按报名先后一键自动排座**：`POST /api/classroom/auto-seat`（支持 `dry_run` 预览与区域/班级/院校/课型过滤）严格遵循 3 级优先级（`signup_at` 报名时间 → 四项必缴缴清时间 → 建档顺序）；支持 `seat/assign`（同生移座自动释放旧座）、`seat/swap`（事务先停后插原子互换）与 `seat/unassign`；跨校区修改在座学员拦截 400、离校退宿（`depart/refund`）自动释放座位，`camp-roster` 导出同步填充真实教室座位号；报到工作台扩充至 `Alt+1~7`（接入教室选座与短信通知步骤）
- **零依赖短信通知网关（`lib/sms.js`）**：纯 `node:crypto` + 原生 `fetch()` 支持阿里云、腾讯云与自定义 Webhook（Bearer + HMAC-SHA256 `X-Lenen-Signature`）；内置 SSRF 协议/主机防护、60s 单生冷却（429）、`sms_logs` 留痕及离线一键复制（`mode='copy'`）；系统设置接入短信网关配置（仅校长 `_system` 可读写，密钥严格脱敏且 `/api/me`/`/api/settings`/`audit` 零明文泄露）
- **数据库 `user_version = 17 → 18` 与 31 项权限**：`GROUPS` 新增「教室」（共 **11 组 / 31 项权限**，新增 `classroom.view`/`classroom.manage`/`classroom.assign`/`sms.send`），老非系统岗位平滑补权，校长自动同步全量 31 项权限；版本与资源戳升级至 `4.2.0` / `?v=39`；新增 `test/v4-phase2b-regression.js` 并接入 `test/run-all.js`（9 大套件）

## [4.1.0] - 2026-12-23 · 乐恩办公系统 Phase 2A

### 新增与升级
- **真实《集训营报到表》双行合并表头零修改直导**：`lib/xlsxmini.js` 新增 `normalizeTableRows()`，自动跳过前 5 行单列横幅标题、清洗表头换行/空白并智能合并双行子表头；扩充 16 列 `autoMap` 支持 `report_no`/`course_type`/`ethnicity`/`school`/`grade`/`contact2_phone` 等字段，手机号自动去空格/短横线；报到/学生/档案抽屉同步支持上述字段及凭证签到栏（定金收据/住宿收据/学员签到）
- **数据库 `user_version = 16 → 17` 无损迁移**：`students` 新增 `report_no`/`course_type`/`ethnicity`/`school`/`grade`/`receipts_json`（+ `idx_students_report_no`）；`dorms` 新增 `key_code`/`key_holder_id`/`key_status`/`key_updated_at`/`key_updated_by`（+ `idx_dorms_key_holder`）；新增 `dorm_key_logs` 钥匙交接流水表（+ `idx_keylog_dorm`）；`departures` 新增 `inspect_json`/`deduct_key`/`deduct_damage`/`deduct_supply`/`receipt_signed`/`receipt_note`/`sign_png`/`dorm_snapshot`；系统设置新增 `key_lost_fee`（默认 `10` 元）
- **宿舍钥匙/锁全闭环与 8 人标准上下铺**：新建/批量建宿舍支持 `key_code` 与「8 人标准上下铺（`1上,2下..8下`）」模板；新增 `GET /api/dorm/key/logs` 与 `POST /api/dorm/key/action`（`issue`/`transfer`/`return`/`lost`/`reset`），支持手写双签字板、严格校验同室在宿接收人、防越权三维范围隔离；钥匙保管人禁直接退床与办结离校，丢失自动扣款并同步未办结离校 `deduct_key`
- **离校 4 步可视化向导与电子手写签字**：新建零依赖 `public/js/signature_pad.js`（Pointer/DPR/PNG 压缩 `<=55KB`，后端魔数 + `<=60KB` 强校验拒绝 SVG/HTML XSS）；新增 `POST /api/depart/inspect`（8 项查房验收 + 损坏/钥匙/物资扣款与建议应退核算）；办结退宿强校验 `sign_png` 并写入退宿前 `dorm_snapshot`
- **4 套乐恩标准表原样打印与导出**：新增 `GET /api/export/dorm-sheet`、`GET /api/export/handover-sheet`、`GET /api/export/camp-roster`（23 列完整总表）、`GET /api/export/bedding-summary`（女/男/合计分组），均支持 JSON 原样 A4 打印（`print.js`）及 `?format=xlsx|csv` 导出（严格 `report.export` 门控、数据范围隔离、零明文身份证）
- **工程与测试**：版本升级至 `4.1.0` / `?v=38`；新增 `test/v4-phase2a-regression.js` 并接入 `test/run-all.js`（8 大套件）

## [4.0.0] - 2026-12-23 · 乐恩办公系统 Phase 1

### 重大升级
- **品牌升级与版本基线**：系统名称升级为「乐恩办公系统」（`VERSION = '4.0.0'`、`ASSET_VER = '37'`），默认设置 `camp_name` 同步为「办公系统」
- **27 项 CRUD 权限矩阵与三维数据范围**：权限点目录扩展 `op` 操作维度（`view`/`create`/`edit`/`delete`/`special`），新增 `student.create`、`student.delete`、`fee.override`、`dorm.view`（共 **27 项 / 10 组**）；数据范围新增 `custom` 三维精细授权（校区 / 班级 / 楼栋或具体宿舍 ID），全面覆盖学生列表/详情/编辑/删除、宿舍列表/改层性别/新建/编辑/删除/批量删除/分配/退床/历史、班级保存与报表接口；前端岗位编辑器升级矩阵式权限配置与三维范围选择器
- **数据库 `user_version = 15 → 16` 无损迁移**：重建 `students` 表使 `idcard` 支持可空（新增部分唯一索引 `idx_students_idcard_nonempty` 保证多空证共存、非空唯一），新增 `contact2_name`/`contact2_phone`/`major`/`health_status`/`requests`/`signup_at`/`arrived_at` 及 `idx_students_phone`；`classes` 新增 `head_teacher_id`；新增 `dorm_floors` 楼层性别表并自动回填；`dorms` 新增 `class_id`（专属班级）与 `bed_names`；`dorm_assign` 新增 `bed_no`（老在宿人员自动按 `1..N` 顺编）与 `override_reason`；老岗位平滑补齐 `student.create`/`student.delete`/`dorm.view`，校长系统岗位自动同步全量 27 项权限
- **无身份证预建档、全维信息采集与缴费门禁**：支持仅凭手机号 + 性别预建档及无身份证 Excel 导入；报到工作台升级 `q` 综合检索（身份证/手机号/姓名，支持 0/1/多条候选卡），现场支持补采 18 位身份证号与第二联系人/专业/健康状况/诉求/到校时间（全链路脱敏）；新增 `fee_gate_strict`（默认 `'1'`）：未交清 4 项必缴费用时默认拦截分宿、领物资与发书（400），拥有 `fee.override` 权限者可填写特批原因放行并落盘审计与备注
- **班级班主任、分配专属宿舍与单班导入**：班级支持绑定班主任（`head_teacher_id`）、一键批量绑定专属宿舍（`GET /api/classes/dorms`、`POST /api/classes/assign-dorms`，冲突 409 支持 `force: true` 覆盖）及「导入本班学员」单班锁定导入模式（`force_class: true`）
- **楼层分男女、专属/混合宿舍与具体床铺号**：新增 `POST /api/dorms/floor-sex` 强制同楼层同性别（重名仍优先 409，有人住禁改层性别）；支持单间与智能建楼按层设置男女、床铺命名模板（`1上,1下...`）；房态图升级床铺级可视化选床与同房换床，自动/快捷分宿严格遵循 **Tier 0 本班专属 → Tier 1 混合宿舍** 并分配最小空床号，`dorm/swap` 连同具体 `bed_no` 互换并拦截跨专属调换
- **工程与测试**：`api()` 非 2xx 错误对象统一挂载 `err.status`；`campuses/delete` (`force_clear: true`) 同步清理 `dorm_floors`、`claim-unassigned` 迁入宿舍同步回填 `dorm_floors`；新增 `test/v4-phase1-regression.js`（48 项 Phase 1 专项回归）并接入 `test/run-all.js`（7 大套件）

## [3.4.2] - 2026-12-22

### 修复与增强
- **教材防重复发放**：`POST /api/book/give` 默认拦截对已领同书学生的重复普通发放（400，不扣库存）；`POST /api/book/batch-give` 重复批量发书自动跳过已领项并返回 `{ updated, skipped }`；丢书补发仍支持 `force: true` 或 `POST /api/book/set`（必填原因留痕）；教材页单人/列表/批量操作同步切换为「已领 / 补发改数量 / 批量跳过已领」清晰状态
- **宿舍删除入口补齐与批量删除**：新增 `POST /api/dorms/batch-delete`（支持 `{ ids }` 与 `{ building, campus }` 隔离模式，事务内删空房、自动跳过有人入住房间并返回 `{ deleted, skipped_occupied }`）；宿舍管理页在「房间列表」（行删 + 多选批量删空房）、「房态图」（删除本楼空房）与房间抽屉顶部补齐一键删除入口（在住房间置灰防误删）
- **缓存版本**：升级为 `3.4.2` / `?v=36`

## [3.4.1] - 2026-12-22

### 修复与增强
- **修复调宿/换宿舍跨校区取值 Bug**：`openSwapDialog` 改取学生真实所属校区 `student_campus`（并在跨校区标签打开时自动拉取目标校区空床与同性室友），分宿明细新增错位入住提醒；`POST /api/dorm/swap` 同步校验双方宿舍与学生所属校区一致，彻底杜绝历史错位宿舍互换
- **新增未归属历史资源一键批量归属**：新增 `POST /api/campus/claim-unassigned`（按 `dorm`/`supply`/`book` 校验对应权限与全校范围），事务内迁移未归属空房或未发放物资/教材并级联更新 `inventory_log.campus`，自动跳过有人入住/发放中/同名冲突项；宿舍与物资/教材页「未归属」视图顶部增加一键归属操作条
- **缓存版本**：升级为 `3.4.1` / `?v=35`（同步 `package.json`、`server.js`、`docker-compose.yml`）

## [3.4.0] - 2026-12-22

### 新增与强隔离
- **多校区资源全链路强隔离（`user_version = 14 → 15`）**：`dorms`、`supplies_catalog`、`books_catalog` 新增 `campus` 列与复合唯一键（`UNIQUE(campus, building, room)` / `UNIQUE(campus, name)`），`inventory_log` 新增 `campus` 快照列并无损回填历史记录（保留原 `id` 与全部关联）；两校区可独立建同名楼栋、物资与教材并拥有各自独立库存
- **后端统一强校验与 5 表级联**：新增 `assertSameCampus()`，宿舍分配/秒分/自动分宿/互换、物资与教材发放/批量发放/修正、库存流水撤销全面强隔离（跨校区或未分校区与具体校区错配均返回 400）；`batch-set` 全套发放按每位学生所属校区独立扣库存；在宿学生、非空宿舍与已发物资/教材禁止直接更换校区（退床后可改）；校区改名事务级联 5 表，删除校区同步校验宿舍/物资/教材引用
- **全站多校区交互与引导**：宿舍、物资、教材页顶部新增校区胶囊切换条（含 URL Hash 持久化与未归属计数），房态图跨校区置暗防呆，智能建楼与目录弹窗支持归属校区；报到工作台第 3/4/5 步为未分校区学生提供原地快捷选校区保存引导；`#classes` 校区卡片展示宿舍/物资/教材计数与直达按钮；宿舍/分宿/物资统计报表与出入库流水均支持 `?campus=`（含 `__none__`）筛选及导出「校区」列
- **工程与测试**：版本与资源戳升级至 `3.4.0` / `?v=34`，保持 **23 项权限点零新增**；`test/security-regression.js` 与 `test/v3-regression.js` 补齐多校区强隔离全链路回归

## [3.3.0] - 2026-12-22

### 新增功能
- **校区与班级管理工作台（`#classes`）**：数据库增量迁移 `user_version = 13 → 14`，新增 `campuses`、`classes` 实体表及 `idx_classes_campus` 索引（自动无损回填既有学生与收费方案中的校区/班级并关联唯一校区）；新增 `GET/POST /api/campuses*` 与 `/api/classes*`（改名级联学生与收费方案，删校区支持 `force_clear: true` 清空归属，删班级受学生引用保护）；新建 `public/js/pages/campuses_classes.js` 提供「校区与班级」双栏管理与「批量分学生」工作台，选班级自动带出绑定校区；学生页、报到页、概览快捷入口与命令面板全面联动，**零新增权限点**（维持 23 项）
- **物资与教材出入库库存管理闭环**：`supplies_catalog` / `books_catalog` 扩展 `stock`、`min_stock`、`unit` 字段，新增 `inventory_log` 流水台账表及索引（`idx_invlog_item`、`idx_invlog_at`、`idx_invlog_stu`）；新建 `public/js/gear_dialogs.js`，扩展 `catalog_dialog.js` 支持单品精细新建（单位/初始入库/预警线）与编辑；新增 `POST /api/inventory/adjust`（入库/出库/盘点调整）与 `GET /api/inventory/logs`（多维筛选、零明文身份证、`.xlsx`/`.csv` 导出）；物资/教材页升级「发放与库存 | 出入库流水」双视图库存看板（低库存/缺货预警），报到第 4/5 步与物资报表同步展示剩余库存、单位与预警状态；系统设置新增 `strict_stock` 严格库存开关（库存不足时拦截发放）
- **全链路误操作修正与流水双回滚撤销**：新增 `POST /api/supply/correct`（必填原因，变更状态自动同步库存）、`POST /api/book/set`（精确设定本数并按差值同步库存）、`POST /api/inventory/revert`（一键事务双回滚：恢复库存并回退学生状态，防重复撤销 409）及 `POST /api/depart/supply-undo`（离校未完结时撤回误收物资并扣回库存）；离校收回物资支持幂等防重复点击虚增库存，教材 `0` 本再退不再改库存或写无效流水；`supply/batch-set` 支持传入 `reason` 批量误操作撤回并记录流水

### 工程与验收
- 版本与资源自动注入戳升级至 `3.3.0` / `?v=33`（同步 `package.json`、`server.js`、`docker-compose.yml`、`AGENTS.md`、`README.md`）
- 新增 `package-plus`、`rotate-ccw`、`edit-3` 纯 SVG 图标及 `getCampusItems()` / `getClassItems()` 缓存接口；`test/security-regression.js` 与 `test/v3-regression.js` 补齐 v3.3.0 全链路回归用例

## [3.2.0] - 2026-12-20

### 稳定性与数据一致性
- **收银对账支付方式快照（`user_version = 12 → 13`）**：`fee_log` 新增 `method` 列并在缴费登记/批量登记/退押金时记录当时收款方式；`/api/report/reconcile` 优先读取历史流水快照（兼容回退旧库 `fee_state.method`），修改方式不再篡改历史流水归类
- **4 项必缴单源真相与并发加固**：抽离 `REQUIRED_FEE_ITEMS` / `REQ_FEE_COUNT` / `reqFeePaidSql` 消除 6 处重复 SQL 并化解模块循环依赖；`POST /api/checkin/undo` 引用校验与状态回退包入 `D.tx()` 事务；`POST /api/dorm/auto` 批量预取必缴齐学生 `Set` 消除循环 N+1；新增 `idx_supply_state_item` 与 `idx_book_state_book` 索引
- **列表截断可观测性与导出放宽**：`/api/fees/list`、`/api/supplies/overview`、`/api/books/overview`、`/api/depart/list`、`/api/leaves`、`/api/audit` 返回 `truncated`/`limit`（`/api/dorms` 返回 `pending_truncated`/`pending_limit`，`/api/report/reconcile` 返回 `logs_total`/`logs_truncated`）；费用/物资/教材导出上限放宽至 `10000`
- **前端全局容错加固**：`api.js` 封装 `safeGet`/`safeSet`/`safeRemove` 及 `safeSession*` 全面替换裸 `localStorage`/`sessionStorage` 调用并统一 401 失效处理；新增 `ui.js` 的 `runAction` 统一防重提交与错误 toast 提示，覆盖全站写操作；启动日志仅在 `admin.must_change=1` 时提示初始密码

### 轻量化与模块化拆分
- **共享弹窗抽取**：新建 `public/js/fee_presets.js`（统一收费方案增删改弹窗）与 `public/js/catalog_dialog.js`（统一物资/书目预设与批量维护弹窗），消除 `fees.js`、`settings.js`、`checkin.js`、`supplies_books.js` 重复代码；`FEE_ITEMS` 统一由 `fee_editor.js` 单源导出
- **大页面拆分**：报到摄像头取景/3:4 裁剪/上传拆至 `public/js/pages/checkin_cam.js`；宿舍新建/编辑与智能建楼向导拆至 `public/js/pages/dorm_builder.js`
- **文档与容器标签同步**：同步更新 `AGENTS.md`、`README.md`、`skills/secure-code-review-node/SKILL.md` 及 `docker-compose.yml`（`lenen-checkin:3.2.0`）；静态资源自动注入版本戳升级为 `?v=32`

### 易用性与交互修复
- **报到与学生页提效**：解耦 `checkin.js` 翻页/搜索与 `loadQueueCounts()`（`/api/dash` 增加 1.5s 节流）；刷卡栏、现场建档与新增学生接通 `idcardStatusHint` 实时校验与性别推断；分校区/分班或建档后主动失效班级/校区元数据缓存
- **宿舍与物资页修复**：修复切楼栋 Tab 丢失 `pendingKw`/`roomKw` 搜索词；待分宿列表默认「已缴齐优先」并支持 `Esc` 取消选中；楼层标题增加入住率进度条；全站列表/筛选栏补齐 `.btn-reset` 重置按钮与 `truncatedNotice` 超限提示条
- **表格与全局效率**：修复 `scores_import.js` 筛选重建表格丢失排序/每页条数；`fees.js` 支持 `#fees?sid=...` 定位；命令面板新增「最近访问学生」与快捷键底部提示，移动端底栏接入待办角标；`reports.js` 收银对账页补充截断提示

### 视觉升级
- 精校明暗双主题对比度与色阶令牌，移除 `.btn:hover` `filter: brightness(...)` 改用锐利 hover 色阶，统计数字统一 `tabular-nums`，全站 UI 字号抬升至 ≥ 12px（打印模板除外）
- 升级登录页渐变顶边与径向遮罩网格、侧栏折叠对齐、磨砂顶栏与键帽 `kbd` 立体感、仪表盘零待办柔和降噪、房态图柔和顶条与入住率细条、表格 sticky 阴影与磨砂 `.bulk-bar` 浮条；合并 `@media print` 规则块并补充 `index.html` `viewport-fit=cover`/`color-scheme`/`theme-color`

## [3.1.0] 2026-12-19 · 智能建宿舍标不可用、分校区/分班级全链路与物资/书目维护修复

### 新增与修复
- **宿舍智能创建与不可用标注**：点击主按钮「新建宿舍」直接进入「智能新建宿舍」向导——填楼号（带已有楼栋联想）、起止楼层（含单层/1~3/1~5/1~6 层快选）、默认性别、默认床位与房号规则（连续/仅单号/仅双号、两位/三位/纯序号、可选前缀）后自动生成全部房号；预览格子默认启用「标为不可用（厕所/水房/杂物间/宿管室/维修中/自定义）」笔刷，多层支持「按尾号整列一键标厕所」与「跳过不建」；房态图与房间抽屉统一升级为「不可用 + 具体原因」标注
- **导入学生后分校区 + 分班级全链路**：数据库增量迁移 `user_version = 11 → 12`（为 `students` 增加 `campus` 字段与 `idx_students_campus` 索引）；新增 `GET /api/campuses` 与 `POST /api/students/batch-assign`（批量同时或单独分配校区与班级，严格校验数据范围）；学生导入模板与 3 步导入向导新增「校区列」「导入时默认校区/默认班级」，并在导入完成第 3 步直接提供「一键给本次导入学生分校区/分班级」卡片；学生管理新增「校区」列、校区筛选、「仅看未分校区/未分班」快捷胶囊与底部「批量分校区/分班级」操作条；360° 抽屉、报到建档与打印回执同步展示/支持编辑校区
- **物资维护与添加书目彻底修复与升级**：修复原空输入框点击「添加物资 / 添加书目」无响应的体验陷阱，现点击即弹窗打开「添加 / 批量维护」向导（含常用预设一键填入与多行/逗号批量添加）；后端 `/api/supplies/catalog` 与 `/api/books/catalog` 同步支持 `names` 数组批量维护；物资/发书页空状态、学生登记区以及报到工作台第 4/5 步均补齐「立即添加物资 / 书目」入口
- **缓存版本**：静态资源自动注入版本戳升级为 `?v=31`

## [3.0.0] 2026-12-19 · 革命性效率重塑：一站式报到、房态图、SSE 同步、打印与运维中心

### 重大体验升级
- **一站式 5 步报到工作台**：将「刷卡建档/拍照 → 缴费登记 → 秒分宿舍 → 领物资 → 发教材」按当前员工实际权限收拢至单屏 5 步流水线（约 5–8 次点击即可完成）；新增全局读卡器监听（无需先点输入框）、3:4 人脸引导框、「办完自动下一位」、`Alt+1..5` 快捷键、`撤销报到`（`/api/checkin/undo`）与报到快捷队列胶囊
- **可视化宿舍房态图与批量建楼**：新增「房态图 / 分宿明细 / 房间列表」三视图，左侧待分宿队列（必缴已齐优先）选中学生后右侧高亮可用房间一键分配；新增 `1..x` **批量建楼器**（`/api/dorms/batch-create`，单次最多 500 间，支持点击格子切换男/女/坏房预览）；新增房间右侧抽屉（退床 `/api/dorm/unassign`、调换、换房、修/删、宿位历史、打印门贴）与同班优先秒分（`/api/dorm/quick-assign`）、一键分宿预演（`dry_run`）
- **缴费方案模板与批量原子登记**：新增 `fee_presets` 收费方案模板（`/api/fee-presets/*`，可绑定班级与默认项，一键套用金额）；全新 `fee_editor.js` 支持收款方式快选胶囊、未保存行高亮、`Ctrl+Enter` 一次保存（`POST /api/fees/batch-set` 单事务提交，无 `fee.edit` 改动已缴项整批回滚）、实时合计与缴齐后一键秒分宿舍
- **360° 学生滑出抽屉与超级数据视图**：右侧滑出抽屉（`drawer.js` + `student_drawer.js`）整合 7 个页签（概览、缴费+流水、宿舍+历史、物资/发书、考勤/请假、成绩、轨迹），支持 `↑/↓` 切上下位与打印回执；新增 `table.js` 超级表格（表头排序、粘性表头、舒适/紧凑密度切换、分页、多选悬浮批量操作条、移动端 `≤ 640px` 自动转卡片）
- **全站批量操作与安全删除**：新增单个新增学生（`/api/student/add`）、安全删除干净已导入误录（`/api/student/delete`）、批量调班（`/api/students/batch-class`）、批量物资登记（`/api/supply/batch-set`）、批量发书（`/api/book/batch-give`）、批量补卡（`/api/att/batch-manual`）、批量开始离校（`/api/depart/batch-start`）、一键收回全部物资（`/api/depart/supply-all`）、撤销离校办理（`/api/depart/cancel`）
- **考勤全屏门禁（Kiosk）与请假增强**：考勤页新增全屏大屏打卡模式（大照片、红黄绿状态反馈、可选浏览器语音播报 TTS、最近 12 条流水）、迟到线判定、缺勤行 `tel:` 拨号与一键补卡/代请假；请假新增快捷时长、修改日期（`/api/leave/edit`）、撤销误录（`/api/leave/delete`）、超期未销假标红及跨日自动状态同步（`syncLeaveStatuses`）
- **可视化 3 步导入向导与宽表成绩**：学生/员工/成绩导入均支持先预览（`/preview`）+ 下拉列映射（含 Excel 列字母）+ 预检（`dry_run`）+ 导出错误行 CSV；学生导入支持重复项「跳过 / 更新手机号与班级」；成绩导入支持宽表多科目一次导入及按科目均值/最高/最低统计
- **纯 CSS 打印引擎与真 `.xlsx` 导出**：新增 `print.js` 支持报到回执单（A4 / 80mm 热敏纸切换）、宿舍门贴与各类报表/点名表打印（零 PDF 依赖）；`xlsxmini.js` 新增公式注入中和（`safeSheetText`）与多工作表支持；全站列表、报表与审计日志均支持 `.xlsx` 与 `.csv` 双格式导出
- **收银日结对账与角色感知工作台**：报表新增「收银对账」（`/api/report/reconcile`，按收款方式与经办人交班汇总）与「物资教材统计」（`/api/report/supplies`）；概览升级为角色感知待办行动条 + 常用快捷入口 + 最近操作动态时间线；审计日志支持日期范围筛选与 JSON 明细可读化摘要
- **多端实时同步（SSE）与新壳布局**：新增零依赖 SSE 代理（`lib/events.js`，`GET /api/events`，上限 200 连接 / 单用户 5 连接、120ms 合并、`X-Accel-Buffering: no`，仅广播变更域名绝不传 PII），前端 900ms 防抖且后台标签页暂停刷新；侧栏重构为 4 组可折叠导航并配实时待办角标（`GET /api/badges`）；通知栈移至顶部居中（不遮挡右侧操作按钮）；新增移动端底部 4+1 快捷栏；`Ctrl K` 命令面板支持搜宿舍与学生快捷子动作
- **员工/岗位管理与系统设置运维中心**：员工列表待激活置顶、支持修改显示姓名（`/api/users/rename`，含校长本人）；岗位编辑器新增 5 套一键角色模板（前台接待/财务出纳/宿管后勤/班主任/副校长）、6 项高危权限标红与班级多选芯片；新增仅校长可见的「系统设置」（`lib/routes_settings.js` + `pages/settings.js`）：机构品牌/迟到线/打印纸型/备份保留数配置、运行健康与安全体检（体积/SSE/HTTPS/默认密码）、`VACUUM INTO` 一键在线热备份与下载（防路径遍历）

### 工程与测试
- 数据库增量迁移 `user_version = 10 → 11`（新增 `settings`、`fee_presets` 表及 3 个索引）
- `server.js` 升级静态资源自动版本戳注入（`ASSET_VER = '30'`，自动重写 `index.html` 的 `?v=__V__` 与 `public/js/**/*.js` 相对 ESM `import`），彻底消除手动改版本戳遗漏
- 全量 `public/js/**/*.js` 保持 **零 `.innerHTML`**；新增 `test/v3-regression.js`（65 项专项回归），接入 `npm test`（6 套全量套件）与 `npm run test:v3`

## [2.0.1] 2026-12-19 · 全站列表补齐、多条件筛选、经办人显示与分宿明细表

### 新增与优化
- **报到登记**：下方直接展示全部报到学生列表（最近报到优先、支持分页与经办人显示）；上方保留 18 位身份证刷卡/建档，同时支持关键词与多条件（状态、性别、班级、分宿状态）实时筛选；点击任意学生即可直接核对报到或查看档案（`/api/checkin/lookup` 同步支持 `student_id` 并校验数据范围）
- **经办人全面展示**：新增数据库增量迁移 `user_version=10`（为 `students` 增加 `checkin_by` 并回填历史已报到记录）；报到登记、缴费登记、学生管理（列表与详情）、宿舍分宿明细、物资登记、教材发书、考勤打卡、请假销假、成绩管理、离校办理均展示经办人姓名（`users.name`，缺省回退账号）；审计日志同步展示操作人姓名
- **学生分宿明细表**：宿舍管理页新增「学生分宿明细」表格，按学生展示楼栋、楼层、宿舍号、状态、分配时间与经办人，支持多条件搜索与 CSV 导出（`GET /api/report/dorm-assign`）；一键自动分配完成后弹窗直接列出本次新分配名单；统计报表同步新增「分宿名单」页签
- **全站列表与多条件搜索**：缴费登记、物资登记、教材发书、离校办理补齐下方全员总表（新增 `/api/fees/list`、`/api/supplies/overview`、`/api/books/overview`、`/api/depart/list`）；统一 `.filter-bar` 多条件筛选栏覆盖报到、缴费、宿舍（分宿明细 + 宿舍一览）、学生、物资、发书、离校、考勤、请假、成绩、报表、员工与审计日志（支持空格分隔多词检索、动态下拉与一键重置）
- **缓存版本**：前端静态资源与 ES Module 版本戳统一升级为 `?v=21`

## [2.0.0] 2026-12-18 · 全面安全加固、缺陷清零与前端重做

### 前端重构与瘦身
- 重做全部 16 个页面与登录/改密界面，拆分为原生 ES Modules（`public/js/*`），移除旧版单体 `public/app.js`
- 替换 `public/vendor`（原 ~1.95 MB / 280+ 文件）：移除 Shoelace 全量（269 chunks）、残留 `pico.min.css`、`sweetalert2.all.min.js`、`animate.min.css` 与含语法错误的旧 `icons.js`
- 引入 4 个锁定版本单文件离线库（共约 494 KB / gzip 约 89 KB）：**Basecoat CSS v1.4.7**（Nova）、**Anime.js v5.1.0**、**@formkit/auto-animate v0.11.0**、**canvas-confetti v1.9.4**（非阻塞动态加载，极端异常时自动降级，尊重 `prefers-reduced-motion`）
- 新建 `public/js/icons.js`（Lucide 路径子集，纯 `createElementNS`，零 `innerHTML`）
- 新增：`Ctrl / ⌘ + K` 快捷命令面板、概览/报表矢量图表（按权限/范围展示，消除无权用户 `今天：undefined`）、可选 Web Audio 刷卡提示音、无损亮暗模式切换、学生列表分页、宿舍编辑弹窗、拖拽导入、发书退回 1 本、密码可见切换
- 修复：报到页 `lookup()` 未绑定事件 / 老学生缺 `idcard` / 照片跨人串用 / 跳转缴费双 `route()` 丢失选中；挂载缴费 `paid` 开关、成绩改分框、员工岗位下拉框、宿舍调换甲回显；改密页取消崩溃；重置密码弹窗降级与二次确认；成绩页导出缺 `&format=csv`；报表页成绩总表缺考试筛选；离校扣款备注落盘；员工新增/导入/改岗自动刷新；拍照 3:4 居中裁剪

### 安全与数据一致性
- 修复：畸形 URL 编码移入 `try/catch` 返回 400（不再挂起或触发 `unhandledRejection`）；`/api/my/password` 补登录校验（401）；`parseCookies` 解码容错；JSON 非对象拦截
- 修复：保护校长/系统账号，禁止非校长重置密码或降级岗位；`enable` 仅限已配岗的 `disabled` 账号；岗位授权不可超出自身权限
- 修复：`fee.edit` 两步绕过（已缴项改金额或撤回未缴均需 `fee.edit`）；金额拒收 `Infinity`/超限并保留两位小数
- 修复：停用、重置密码、改密立即撤销其他会话；改密轮换 `sid`；内存会话 5 秒复核 SQLite（兼容 `reset-admin.js` 外部重置）
- 修复：`/api/report/scores` 增加 `score.view` 与班级范围校验；`/api/leaves` SQL 下推范围并允许 `leave.close` 查看；导入/编辑/建档校验目标班级范围；`/api/audit?limit=-1` 钳制为 `1..2000` 并校验 `report.export`
- 修复：列表/详情/请假/离校/打卡接口与审计日志脱敏身份证（不再回传/写入明文 18 位）；消除 4 处重复审计；修复 `student/edit` 空 `idcard_mask`
- 修复：物资/书目删除改为有引用时软归档，`depart/refund` 仅拦截 `已领` 且存在于目录的物资（消除删目录与「未领/缺」导致的离校永久卡死）；`departures` 新增 `refund_note`
- 修复：岗位重名 409 与 `perms`/`scope` 校验；`scores/import`、`depart/start`、`leave/close` 补事务；`dorm/assign` 拦截坏宿舍与已离校；`dorm/swap` 保留调宿历史；`dorm/auto` 去 N+1 与按范围过滤；考勤补卡 `manual=1`、日期校验与历史已销假兼容；未来请假不立即改状态；打卡文案与备份文件名统一上海时区
- 修复：`xlsxmini.js` 增加 Zip 炸弹 `maxOutputLength` 与越界检查、`Map` 防原型污染、统一 400 错误、GB18030/GBK CSV 回退、CSV 公式注入转义；`checkIdcard` 增加真实出生日期校验；照片魔数校验与 ETag/304

### 性能、运维与测试
- 异步 `scrypt` + 密码长度上限（128 位）；会话续期写库 5 分钟节流；`sessions`/`failCnt` 定时清理与滑动窗口；静态资源先查 gzip 缓存再读盘 + ETag/304；`vendor` 仅带 `?v=` 才设 `immutable`；CSP 去掉 `script-src 'unsafe-inline'`；`errLog` 5 MB 轮转；优雅退出释放空闲连接；新增 6 个 SQLite 索引与增量 `user_version=9` 迁移
- 新增 `package.json`（零运行时依赖）、`test/check-syntax.js`、`test/security-regression.js`、`test/run-all.js`、`public/vendor/VENDOR.md`；`test/audit.js` 实现真正自起自停
- 加固 `Dockerfile`（锁定 `node:22.14-alpine`、非 `root` 用户、含 `deploy/`、健康检查改 `/api/health` 探库）；对齐 `DOCKER.md`、`README.md` 与 `deploy/reset-admin.js` / `deploy/setup-tasks.js`

## [1.3.8] 2026-11-01 · 正确性批（用户令：先保证"正常"）
- 修复：列表/档案/考勤/审计等 7 处时间显示按北京时间（原来显示 UTC，早 8 小时）
- 修复：离开报到页自动关闭摄像头（原来切页后摄像头保持开启）
- 修复：会话过期自动回到登录页（原来之后每个操作只报错）
- 修复：学生导入模板示例身份证校验码错误（照抄示例必报错）
- 修复：班级范围岗位的学生列表改为 SQL 内过滤（人数多时不再漏人）
- 修复：Excel 导出的科学计数法数值（1.38E10）自动归一
- 修复：README 方式 B 的环境变量拼写（LENEN_DATA）与不存在的文件引用
- 统一：按学生查询收拢为 getStudentScoped（整数校验+范围校验一处实现）
- UI：报表/成绩页空数据提示；宿舍调换乙选人回显；请假日期前端前置校验；删除按钮可访问名

## [1.3.7] 2026-11-01 · 十 skill 独立审查批
- 修复：照片接口数据范围越权；登录锁定改用 socket 地址（XFF 可伪造）
- 新增：失败登录审计、优雅停机、未捕获异常兜底、错误日志落盘 data/logs/error.log
- 新增：免登录健康检查 /api/health；7 处多写操作包事务；备份恢复演练入测试
- 修复：宿舍列表/报表 N+1 查询；color-mix 静态回退；触控目标与无障碍标签

## [1.3.6] 2026-11-01 · 手机端修复
- 修复：移除 X-Frame-Options/frame-ancestors（隧道 iframe 访问整页被拒渲染）
- 修复：登录/注册页组件不可用时降级原生输入框/按钮；登录盒窄屏不溢出

## [1.3.5] 2026-11-01 · 安全审查批（skill 复审）
- 修复：Origin 严格比对；must_change 服务端强制；退款封顶实缴押金；请假重叠 409
- 新增：安全响应头（nosniff/Referrer-Policy/CSP/接口 no-store）、注册限流、强随机重置密码、耗时对齐、成绩导入范围校验、500 通用文案

## [1.3.4] 2026-11-01 · 首轮全面审查批
- 修复：改密页降级模式提交按钮；宿舍改名撞号 409；销假越权；报到照片先校验后写库
- 新增：205 项全功能实操测试 test/audit.js

## [1.3.0-1.3.3] 2026-11-01
- Shoelace 组件库全量迁移；改密两遍确认+强度条；防御式密码表单；纯 DOM 改密成功页；强度算法重写；管理员自助重置工具 deploy/reset-admin.js

## [1.1.0 - 1.2.1]
- 学生管理页/持久会话/自助注册；暗色模式/性能轮（gzip、分级缓存、加载条、竞态防护）
