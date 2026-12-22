# 乐恩报到管理系统 — Agent 规则

## 定位与技术栈
- 面向线下集训营的内部员工管理系统（无学生端）。
- **纯 Node.js ≥ 22.13（内置 `node:sqlite`），零 npm 运行时依赖**。严禁随意引入第三方 npm 依赖或重写为框架。
- 入口：`server.js`（默认端口 `8800`，`LENEN_PORT` 可改）；后端模块：`lib/`（含 `events.js` 轻量 SSE 代理与 `routes_settings.js` 设置/模板/角标/校区班级/备份路由）；前端：`public/`（原生 ESM 模块化，v3.3 含 `campuses_classes.js` 与 `gear_dialogs.js` 共享弹窗）；测试：`test/`；部署脚本：`deploy/`。
- 数据库 schema 当前版本 `user_version = 15`（`dorms`、`supplies_catalog`、`books_catalog`、`inventory_log` 均带 `campus` 字段实施多校区强隔离；唯一键分别为 `UNIQUE(campus, building, room)` 与 `UNIQUE(campus, name)`）；所有迁移集中在 `lib/db.js`。
- 多校区强隔离红线：学生只能分配同校区宿舍、领取同校区物资/教材（统一经 `lib/util.js` 的 `assertSameCampus()` 校验）；在住宿舍学生必须先退床再更换校区；校区改名级联 5 张表，删除须检查学生/宿舍/物资/教材引用。
- 库存联动单源真相：所有影响物资/教材库存的写入点必须包在 `D.tx()` 中并经 `lib/util.js` 的 `adjustStock()` 原子扣减/回增并写入 `inventory_log`（严禁物理删除流水，误操作用反向修正）。
- 4 项必缴单源真相：`lib/perm.js` 的 `REQUIRED_FEE_ITEMS` 与 `lib/util.js` 的 `reqFeePaidSql()` / `REQ_FEE_COUNT`，严禁在路由中重复内联 `'报名费','住宿费','书费','学费'` 子查询。
- **静态资源版本戳**：`public/js/**/*.js` 内相对 ESM `import` **不要**手写 `?v=`，`server.js` 会在读取并缓存静态文件时按 `ASSET_VER` 自动注入 `?v=`（以及替换 `index.html` 中的 `?v=__V__`）。

## 常用命令
- 启动服务：`node server.js`
- 语法检查：`npm run check`（`node test/check-syntax.js`）
- 全量测试：`npm test`（`node test/run-all.js`）
- 单项测试：`npm run test:full` / `npm run test:audit` / `npm run test:security` / `npm run test:v3`
- 数据备份：`npm run backup`

## 核心状态机与硬禁忌
- 状态机：`已导入 → 报到中 → 在训 ⇄ 请假中 → 离校办理中 → 已离校`。
- **隐私与脱敏**：任何列表、详情、请假、离校、打卡接口、SSE 广播（仅允许发变更域名）及审计日志**严禁**回传或写入明文 18 位身份证号，必须使用脱敏字段。
- **权限边界**：23 个权限点（10 组，严禁随意增减）+ 数据范围（全部 / 指定班级）。涉钱（`fee.edit` / 退押金）、涉分（改成绩）、涉密（员工/岗位/审计）接口必须同时校验权限点与班级范围；禁止非校长重置校长密码、降级或授予超出自身的权限。
- **会话与事务**：改密/重置密码/停用员工必须撤销其他会话并轮换 `sid`；涉及费用、成绩导入、离校、请假销假、宿舍调换的写操作必须使用 SQLite 事务。
- **前端安全**：全量 `public/js/**/*.js` 禁止 `.innerHTML`（`test/v3-regression.js` 会强制校验）；图标沿用 `public/js/icons.js`（`createElementNS`）；存储读写统一走 `public/js/api.js` 安全封装。
- **软归档**：已被引用的物资/书目删除时必须软归档，防止卡死在训学生的离校流程。

## 交付要求
- 任何改动后至少运行 `npm run check`；涉及权限/费用/脱敏/状态机改动必须运行 `npm run test:security`、`npm run test:v3` 与 `npm test`。
