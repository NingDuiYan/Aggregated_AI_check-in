# 项目进度与维护记录（PROGRESS.md）

最后更新：2026-12-15  
当前阶段：**Phase 1.6 进行中**（AI 平台适配器扩展）  
开发与协作规范见：[AGENTS.md](./AGENTS.md)

---

## 1. 演进路线图（Roadmap）

项目定位为从本地多账号自动签到脚本演进为**个人多平台签到聚合网站**（方案 A），并为后续按需升级多用户公网部署保留清晰演进路径：

- [x] **Phase 0 — 稳定性、安全与性能加固**（2026-12-15 完成）
- [x] **Phase 1 — 个人多平台聚合架构（方案 A）**（2026-12-15 完成）
- [x] **Phase 1.5 — 日常运维、前端模块化与自动化测试**（2026-12-15 完成）
- [x] **Phase 1.5.1 — 调度一致性、绑定会话治理与模块拆分**（2026-12-15 完成）
- [ ] **Phase 1.6 — 更多平台适配器与部署体验**（规划中）
- [ ] **Phase 2 — 多用户公网化（方案 B）**（按需启动，暂缓）

---

## 2. 已完成里程碑

### Phase 1.6：AI 编程平台适配器扩展（进行中）

目标：只围绕「个人 AI 编程 / 编辑器类」平台的每日签到领额度做扩展，保持项目定位单一。

- **定位纠偏**：确认项目只接 Trae、WorkBuddy 这类 AI 编程平台的每日签到领积分/额度；模型社区（魔搭 ModelScope）、聊天助手（智谱清言）、通用网站签到均不属于范围，已移除对应的临时适配器（`modelscope` / `astudio` / `custom`）。
- **新增 Qoder 适配器**（`lib/adapters/qoder.js`）：个人访问令牌（PAT）换短期 jobToken 后领取每日赠送积分；区分国内版 `openapi.qoder.com.cn` 与海外版 `openapi.qoder.sh`（凭证 `region`，默认国内版）；每日活动按 UTC+8 的 10:00 换轮，早于 10:00 返回「活动未开始」交给调度重试，重复领取（`replayed`）与 `claimStatus !== CLAIMABLE` 均按「今日已领」处理。
- **新增 ZCode 适配器**（`lib/adapters/zcode.js`）：`GET /api/v1/marketing/touch?seq=0` 读客户端横幅投放，递归提取 `claim_zcode_plan` 的 `plan_id` 后逐个 `POST /api/v1/zcode-plan/billing/claim`；业务码 1003 视为已领，3007 明确提示「需在 ZCode 客户端内领取（客户端安全校验）」，没有横幅时返回未完成以便重试。
- **新增 MiniMax Code 适配器**（`lib/adapters/minimax.js`）：`signin/status` + `signin/claim`，按客户端算法附加 `x-timestamp` / `x-signature`（`md5(时间戳 + 盐 + 请求体)`）；自行跟随 307 重定向以保留 `Authorization`；`status=3` 与 `claim_result=2` 均按今日已签处理。
- **本机读取通用化**：适配器新增可选 `readLocalCredential()`，新增通用路由 `POST /api/accounts/:platform/local`、`POST /api/accounts/:id/refresh-local`，前端「从本机读取/刷新」按钮改为 schema 驱动（Trae、ZCode 自动出现，不再写死 Trae 文案）；`scripts/decrypt-token.js` 的调用下沉到 `lib/local/trae.js`。
- **ZCode 本机读取**：新增 `lib/local/zcode.js`，解密 `~/.zcode/v2/credentials.json` 的 `zcodejwttoken`，兼容明文、`enc:v1`、`enc:v2:env` 与 `enc:v2:os`（Windows 经 CredReadW 读系统凭据管理器）；已在本机 ZCode 4.x 实测读取成功。
- **MiniMax 本机读取**：新增 `lib/local/minimax.js`，读 `~/.minimax/auth/<env>/<region>/mcode-public/auth.json` 的 `records`，取过期时间最晚的一条，并按目录推断国内站 / 国际站；只读 access token，不替客户端刷新（refresh token 一次性，动它会顶掉客户端登录）。
- **已知限制**：MiniMax 的 token 过期后仍需打开客户端刷新（服务端不代刷）；ZCode 的礼包领取若被客户端安全校验拦截，只能在 ZCode App 内完成。
- **Qoder 轮次单独判断**：适配器新增可选钩子 `dayStart(now)` 声明「当天」起点，`scheduler.needsCheckinToday` 对这类平台按本轮（UTC+8 10:00 → 次日 09:59）判断是否已签，不再套自然日。修复了次日 8:30 把上一轮的成功误判成「今天没签」、反复请求直到耗尽重试次数的问题。
- **测试**：`test/adapters.test.js` 用 mock fetch 覆盖三家平台的过期 / 已签 / 成功 / 异常分支，`test/local.test.js` 覆盖 ZCode 明文与 `enc:v1` 解密、MiniMax 记录挑选与过期兜底、缺失文件时的 400；`npm run check && npm test` 全绿（34 项）。

- **Windows 常驻运行**：新增 `scripts/service/start-hidden.vbs`（隐藏窗口启动、日志重定向到 `logs/service.log`）、`install.ps1`、`uninstall.ps1` 与 `npm run service:install` / `service:uninstall`。计划任务登录后触发、不限执行时长、异常退出一分钟内最多重启 3 次；卸载只删任务，不动 `data/`。
- **签到统计面板**：新增 `lib/stats.js`（`summarize` 纯函数 + `buildStats`）与 `GET /api/stats?days=7|30`，按日期 / 平台 / 账号统计次数、成功、失败与成功率；前端在账号列表下方新增统计卡片（成功率概览、每日趋势柱状、平台拆表），支持 7/30 天切换，随签到操作与 60 秒轮询自动刷新。统计口径只覆盖 `history.json` 实际保留的记录，不对缺失天数补算，因此不虚构成功率。

### Phase 1.5.1：调度一致性、绑定会话治理与模块拆分（2026-12-15）

目标：修复调度展示与实际执行不一致、手动全量结果残缺、扫码取消无效等正确性问题，并把超长文件拆到可维护规模。

- **调度状态与执行对齐**：`scheduler.getNextRun()` 改为以待签账号实际状态判断，当天收工后新增账号不再出现「显示明天、实际马上补签」的矛盾。
- **手动全量结果完整**：新增 `scheduler.runAllAccounts()`，自动任务进行中时先等待再补签剩余账号，并把当天已签成账号补进结果，前端统计不再遗漏。
- **签到落库统一**：新增 `scheduler.runOne(account)`，单账号签到与批量签到共用同一套写历史/`lastCheckin` 逻辑，删除 `server.js` 中的重复实现。
- **扫码绑定可取消**：新增 `POST /api/bind/workbuddy/cancel/:sessionId`，关闭浏览器上下文并终止轮询；前端关闭/返回弹层时自动取消。同时绑定上限 2 个会话，重绑时若登录态与其他账号重复会明确报错而不是静默失败。
- **模块拆分**：新增 `lib/accounts.js`（凭证脱敏/校验、判重新增与更新、本机登录态读取）与 `lib/bind/workbuddy.js`（扫码绑定流程），`server.js` 从 695 行降到约 457 行；前端拆为 `app.js` / `bind.js` / `settings.js`，均低于 500 行。
- **体验与清理**：账号列表每 60 秒（页面可见时）自动刷新；平台标签按 id 哈希分配中性色板，新增平台不再复用 Trae 配色；凭证脱敏改为只显示长度；修正编辑弹层二维码未重置的问题；删除 `maybeRunDaily` 的无调用方参数；`decrypt-token.js` 文案改为本机服务口径。
- **测试补充**：新增 `getNextRun` 待签回归、`runOne`、`runAllAccounts` 合并、Trae 适配器响应映射（mock fetch）、单账号签到 API 与取消绑定 404 等用例。

---

### Phase 1.5：凭证原地更新、可配置调度、前端拆分与自动化测试（2026-12-15）

目标：解决日常运维核心痛点（凭证过期需删号重加、签到时间写死），完成前端模块化拆分，并建立零依赖自动化回归测试体系。

- **账号凭证原地更新与重绑**：
  - `lib/store.js` 新增 `getAccount(id)`、`updateAccount(id, patch)`（保留原 `id`/`createdAt`，更新凭证时自动清除旧失败标注），并增加 JSON 类型校验与动态 `getDataDir()`。
  - `server.js` 新增 `PUT /api/accounts/:id`（改名/更新凭证、冲突返回 409）、`POST /api/accounts/:id/refresh-trae`（Trae 一键从本机刷新覆盖）以及 `POST /api/bind/workbuddy/start` 支持 `accountId` 重绑已有账号；凭证脱敏升级为按适配器 schema 通用展示。
- **定时调度网页可配置并实时生效**：
  - `lib/scheduler.js` 新增 `getScheduleConfig`、`normalizeSchedule`、`validateScheduleInput`，从 `settings.json` 动态读取 `enabled`、`hour`、`minute`、`retryIntervalMinutes`、`maxAttempts`，修改即生效无需重启。
  - `GET/POST /api/settings` 支持独立或联合保存通知与调度配置，`GET /api/status` 同步返回当前生效调度摘要。
  - `server.js` 重构为 `createApp()` / `startServer()` 工厂模式，支持测试以 `port: 0` 与 `enableScheduler: false` 隔离启动。
- **前端模块化拆分与体验增强**：
  - 将原单文件 `public/index.html` 拆分为零构建三文件：`public/index.html` + `public/app.css` + `public/app.js`。
  - 账号卡片新增「更新凭证」按钮与通用编辑弹层（支持改备注、Trae 一键本机刷新、WorkBuddy 重新扫码更新或手动填新凭证），凭证过期时展示「凭证过期」标签。
  - 新增「定时调度」设置卡片并与「自动签到推送」并排展示；页头副标题与状态徽标随调度设置动态更新；修复 `toast()` 连续提示被前一次定时器提前隐藏的问题。
- **自动化回归测试套件**：
  - 新增 `test/store.test.js`、`test/adapters.test.js`、`test/scheduler.test.js`、`test/api.test.js`（基于 Node 内置 `node:test` + `node:assert/strict`，零新增依赖）。
  - `package.json` 新增 `npm test` 与 `npm run check`。

**验证结果**：
- `npm run check` 全量 11 个 JS 文件语法检查通过。
- `npm test` 4 个测试套件共 **14 项测试全部通过**（约 670ms，完全使用临时 `DATA_DIR`，未触碰真实 `data/`）。

---

### Phase 1：平台适配器插件化与通知推送（2026-12-15）

目标：解耦平台硬编码，实现“新增一个平台 = 新增一个适配器文件，前端零改动”，并补齐自动签到结果推送。

- **浏览器实例抽离**：新增 `lib/browser.js`，统一 `launchBrowser`、共享浏览器懒加载与 10 分钟空闲回收。
- **平台适配器架构**：新增 `lib/adapters/index.js` 注册表，拆分 `trae.js` 与 `workbuddy.js`，`lib/checkin.js` 精简为分发器。
- **通知推送系统**：新增 `lib/notify.js`（Server酱 / Bark / Telegram，支持仅失败推送与测试发送）；`store.js` 新增 `settings.json` 读写与 `DATA_DIR` 覆盖；调度器自动签到后异步推送结果汇总。
- **API 与前端升级**：新增 `/api/platforms`、通用 `POST /api/accounts`、`/api/settings`、`/api/notify/test`；前端改为 schema 驱动渲染添加账号弹窗与通知设置区。

---

### Phase 0：稳定性、调度精度与性能优化（2026-12-15）

目标：修复生产隐患，消除单点故障与无效重试，降低多账号签到耗时。

- **存储可靠性**：`readJsonSafe` 防坏文件崩溃 + `writeJsonAtomic` 原子替换。
- **网络与进程健壮性**：Trae / WorkBuddy 请求增加 20 秒超时；Express 4 异步路由 `wrap` 包装 + 统一错误中间件；优雅退出清理 Chromium。
- **调度器重构**：按账号 `lastCheckin` 精准重试、并发上限 3、`inFlight` 防重入、准确计算重试窗口与下次执行时间。
- **安全与一致性**：写操作本机同源 `Origin` 校验（防 localhost CSRF）；手动单账号签到补写历史并引入 `accountId` 精确匹配；`package.json` 声明 `node >=18`。

---

## 3. 当前已知限制与技术债

1. **凭证明文存储**：`data/accounts.json` 与 `data/settings.json` 明文保存在本机，仅适用于本机/个人可信环境；若公网部署或开放多用户，必须先实现鉴权与 AES-256-GCM 静态加密。
2. **版本控制**：当前工作目录尚未初始化 Git 仓库（非 git repo），建议尽快 `git init` 建立提交基线。初始化前请按 [AGENTS.md](./AGENTS.md) 6.1 复核忽略规则，确保 `data/`、`logs/`、`.env*`、本机客户端凭据与截图不会进入仓库。
3. **无头扫码流程依赖页面 DOM**：WorkBuddy 扫码绑定依赖目标登录页按钮与二维码结构，若目标站点改版需同步调整 `lib/bind/workbuddy.js` 中的选择器；绑定会话保存在内存中，服务重启后需重新发起。

---

## 4. 后续待办规划（Backlog）

### P1（推荐下一步）
- [ ] **初始化 Git 仓库与版本基线**：确认 `.gitignore` 生效后建立初始提交。
- [ ] **真实签到冒烟验证**：用 ZCode / MiniMax 本机读取各添加一个账号并手动签到一次，确认横幅投放、签到表解析与过期提示符合预期。

### P2（能力扩展）
- [ ] **多渠道通知扩展**：按需增加飞书 / 钉钉 / 企业微信 Webhook、Webhook 自定义模板。
- [x] **签到统计面板**：按账号/平台统计近 7/30 天签到成功率与每日趋势（历史未记录积分数值，故不做积分变化曲线）。
- [ ] **账号独立计划**：支持单个账号自定义签到时间或临时禁用（不参与批量自动签到）。

### P3（部署与远期可选）
- [x] **本机常驻运行方案（Windows 计划任务）**：登录自启、隐藏窗口、崩溃自动重启，日志落 `logs/service.log`；PM2 / Docker 方案暂不需要。
- [ ] **公网个人自用部署指南**：Caddy 反代 + 访问鉴权 + HTTPS。
- [ ] **多用户平台化（Phase 2，按需评估）**：用户认证、SQLite 多租户、凭证加密、全局浏览器任务队列限流。
