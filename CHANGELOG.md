# 更新日志

所有对外变更记录在此文件。格式参考 Keep a Changelog；版本号：主.次.修订。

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
