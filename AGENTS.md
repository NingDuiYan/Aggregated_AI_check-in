# AGENTS.md

本文件面向参与本仓库开发与维护的 AI Coding Agent 及开发者，说明项目架构、开发规范、安全红线与验证方式。当前项目进度与待办见 [PROGRESS.md](./PROGRESS.md)。

## 1. 项目定位与技术栈

- **定位**：个人多平台自动签到聚合服务（本地运行，单页 Web 管理），默认监听 `http://127.0.0.1:3000`。
- **运行环境**：Node.js `>=18`（依赖原生 `fetch`、`AbortSignal.timeout`、`crypto.randomUUID`、`node:test`），CommonJS 模块。
- **依赖**：`express` 4 + `playwright` 1.55，无构建工具、无外部数据库。
- **前端**：零构建静态页面 [public/index.html](./public/index.html) + [public/app.css](./public/app.css)，脚本拆为 [public/app.js](./public/app.js)、[public/bind.js](./public/bind.js)、[public/settings.js](./public/settings.js)，按顺序直接加载。

## 2. 目录结构与模块职责

```text
auto-checkin-server/
├── server.js                   # Express 应用工厂 createApp/startServer、本机 Origin 校验、API 路由、绑定会话管理与优雅退出
├── lib/
│   ├── store.js                # data/ 下 JSON 文件的防损坏/类型校验读取、原子写入、账号 CRUD 与 updateAccount
│   ├── accounts.js             # 账号领域逻辑（凭证脱敏/校验、按平台判重新增与更新、本机 Trae 登录态读取、历史兜底）
│   ├── browser.js              # 无头浏览器启动（chrome -> msedge -> bundled）与共享实例懒加载/空闲回收
│   ├── bind/
│   │   └── workbuddy.js        # WorkBuddy 扫码绑定（登录页操作、二维码裁剪、登录轮询与取消）
│   ├── adapters/
│   │   ├── index.js            # 平台适配器注册表（register / getAdapter / listAdapters）
│   │   ├── trae.js             # Trae 适配器（纯 API + token/deviceId）
│   │   ├── workbuddy.js        # WorkBuddy 适配器（共享浏览器上下文 + cookie）
│   │   ├── qoder.js            # Qoder 适配器（PAT 换 jobToken 后领每日赠送积分）
│   │   ├── zcode.js            # ZCode 适配器（会话 token 读横幅投放并领每日礼包）
│   │   └── minimax.js          # MiniMax Code 适配器（access token + 请求签名领签到积分）
│   ├── local/
│   │   ├── trae.js             # 本机 Trae 登录态读取（调用 scripts/decrypt-token.js）
│   │   ├── zcode.js            # 本机 ZCode 登录态读取（AES-256-GCM 解密，`enc:v2:os` 走系统钥匙串）
│   │   └── minimax.js          # 本机 MiniMax Code 登录态读取（只读 access token，不替客户端刷新）
│   ├── checkin.js              # 统一签到分发器 doCheckin(account)，屏蔽平台差异与异常兜底
│   ├── scheduler.js            # 每分钟轮询调度（网页可配置时刻/开关/重试、按账号精准重试、并发控制、防重入、触发推送）
│   ├── notify.js               # 签到结果推送（Server酱 / Bark / Telegram，支持仅失败推送与测试通知）
│   └── stats.js                # 签到统计（近 7/30 天成功率、每日趋势、按平台/账号拆分）
├── scripts/
│   ├── decrypt-token.js        # 本机 Trae 桌面端 storage.json 解密提取 token 与 deviceId
│   └── service/                # Windows 计划任务常驻（登录自启、隐藏窗口、崩溃自动重启）
│       ├── start-hidden.vbs    # 由计划任务调用，隐藏窗口启动 node 并把日志写入 logs/service.log
│       ├── install.ps1         # 注册计划任务（可指定端口）
│       └── uninstall.ps1       # 卸载计划任务
├── public/
│   ├── index.html              # 单页 HTML 结构（账号列表、历史记录、调度与通知设置、添加/编辑账号弹层）
│   ├── app.css                 # 暗金主题样式表
│   ├── app.js                  # 公共工具、账号列表、历史与手动签到（含 60 秒可见性轮询）
│   ├── bind.js                 # 添加/更新账号弹层与扫码绑定流程（含取消绑定）
│   └── settings.js             # 定时调度与通知推送设置
├── test/
│   ├── store.test.js           # 存储层单元测试（CRUD、updateAccount、坏文件兜底、200 条裁剪、原子写入）
│   ├── adapters.test.js        # 适配器注册表、doCheckin 分发/异常兜底与各平台响应映射测试
│   ├── scheduler.test.js       # 调度策略、参数校验、暂停开关、精准重试、getNextRun 与任务合并测试
│   └── api.test.js             # 随机端口 + 隔离 DATA_DIR 的 HTTP API 集成测试（含 CSRF 校验与单账号签到）
└── data/                       # 运行时数据（已 .gitignore，严禁提交或外传）
    ├── accounts.json           # 账号列表与凭证、lastCheckin、updatedAt
    ├── history.json            # 最近 200 条签到历史
    ├── state.json              # 调度状态（lastRunDate / lastAttemptDate / lastAttemptAt / lastAttempts）
    └── settings.json           # 应用设置（schedule 调度参数 + notify 通知渠道配置与 onlyFail）
```

## 3. 核心机制与设计约定

### 3.1 签到与调度链路
- **统一入口**：单账号与批量签到统一走 `scheduler.runOne(account)` / `scheduler.runAll({ accounts })`，内部调用 `lib/checkin.js` 的 `doCheckin(account)` 并负责写历史与 `lastCheckin`，禁止在路由层重复实现落库逻辑。
- **可配置调度**：`scheduler.getScheduleConfig()` 从 `data/settings.json` 的 `schedule` 字段读取配置（默认 `enabled: true, hour: 8, minute: 30, retryIntervalMinutes: 30, maxAttempts: 3`），修改后**实时生效**，无需重启服务。
- **按账号精准重试**：`scheduler.needsCheckinToday(account, today)` 根据账号自身 `lastCheckin` 判断当天是否仍需签到；若适配器提供 `dayStart(now)`（如 Qoder 每天 10:00 换轮），则按该平台的轮次起点判断，而不是自然日；重试只跑未签成的账号，不会因部分账号成功而跳过失败账号。
- **防重入与并发**：`scheduler.runAll()` 通过 `inFlight` 复用进行中的任务，并发上限 `CHECKIN_CONCURRENCY = 3`。
- **手动全量补全**：`scheduler.runAllAccounts()` 会先等待进行中的自动任务结束，再补签剩余账号，并把当天已签成的账号补进结果，保证前端统计覆盖全部账号而非某个子集。
- **状态展示一致**：`scheduler.getNextRun()` 以待签账号实际状态为准（而非仅看 `lastRunDate`），当天收工后新增账号会返回 `pending: true`，避免「显示明天、实际马上补签」的矛盾。
- **浏览器复用**：需要浏览器上下文的适配器与 WorkBuddy 扫码绑定统一调用 `lib/browser.js` 的 `getSharedBrowser()`，单次签到/绑定只创建并关闭独立 `BrowserContext`，共享浏览器空闲 10 分钟后自动关闭；服务收到 `SIGINT`/`SIGTERM` 时调用 `closeSharedBrowser()` 清理进程。
- **扫码取消**：绑定会话支持 `POST /api/bind/workbuddy/cancel/:sessionId`，关闭上下文并终止轮询；前端关闭弹层时必须调用，避免后台继续扫码并静默落库。同时进行的绑定会话上限为 `MAX_BIND_SESSIONS = 2`。

### 3.2 存储层约定
- 所有 JSON 读写必须通过 `lib/store.js` 的 `readJsonSafe`（含类型校验）与 `writeJsonAtomic`（写临时文件再 `renameSync`），禁止在其他模块直接用 `fs.writeFileSync` 写数据文件。
- 存储层使用同步 I/O，在单线程事件循环下天然避免并发写覆盖，无需文件锁。
- `updateAccount(id, patch)` 更新凭证时会保留原 `id`/`createdAt`，并在旧 `lastCheckin.ok === false` 时清除旧失败标注，避免界面继续误报过期。
- 数据目录默认为 `./data`，可通过环境变量 `DATA_DIR` 覆盖（`store.getDataDir()` 动态解析，便于隔离测试）。

### 3.3 前后端协作约定
- 后端新增平台适配器后，前端通过 `GET /api/platforms` 动态获取平台列表与 `credentialSchema`，自动渲染添加账号表单、更新凭证表单、标签名及历史记录名称，通常无需改动前端文件。
- 平台标签配色由 `public/app.js` 的 `tagClassFor()` 分配：内置平台固定 `tag-trae` / `tag-wb`，新平台按 id 哈希落到 `tag-neutral-1~3`，新增平台无需改前端样式。
- 前端脚本按 `bind.js` → `settings.js` → `app.js` 顺序加载，共享全局函数与状态；`app.js` 最后执行 `refresh()` 初始化。
- 凭证脱敏只暴露长度（`<已隐藏,共 N 字符>`），不得在列表接口返回任何凭证前缀。
- `server.js` 导出 `{ createApp, startServer }` 且仅在 `require.main === module` 时自动监听，方便测试以 `startServer({ port: 0, enableScheduler: false })` 启动隔离实例。

### 3.4 内置平台与项目边界
- 内置平台：`trae`、`workbuddy`、`qoder`、`zcode`、`minimax`；前端平台卡片、添加表单与更新表单全部由 `GET /api/platforms` 的 `credentialSchema` 驱动。
- **项目边界**：只接「个人 AI 编程 / 编辑器类」平台的每日签到领额度（Trae、WorkBuddy 这类）。模型社区（魔搭）、聊天助手（智谱清言）、通用网站签到一律不接，保持定位单一。
- `qoder`：个人访问令牌（PAT）→ `POST {openApi}/api/v1/jobToken/exchange` 换 jobToken → `GET /sash/api/v1/me/campaigns` 找当天 `CLAIM_BENEFIT` → `POST .../campaigns/{id}/claim`。国内版 `openapi.qoder.com.cn`、海外版 `openapi.qoder.sh`，由凭证 `region` 选择（默认 `cn`）。每日活动按 UTC+8 的 10:00 换轮，早于 10:00 返回「活动未开始」让调度重试；`replayed` 与 `claimStatus !== CLAIMABLE` 都按「今日已领」处理。由于轮次跨自然日，适配器额外提供 `dayStart(now)`，`scheduler.needsCheckinToday` 对这类平台按本轮起点判断是否已签，不套用自然日。
- `zcode`：`GET {zcode.z.ai}/api/v1/marketing/touch?seq=0` 读横幅投放，递归找 `claim_zcode_plan` 的 `plan_id`，再 `POST /api/v1/zcode-plan/billing/claim` 逐个领取。业务码 0 成功、1003 已领、1004 无资格、3002 限流、3007 需客户端安全校验（只能提示去 App 领取）。凭证是客户端会话 token，不是 GLM Coding Plan 的 API Key；请求必须带 `X-ZCode-App-Version`（版本过低时横幅 feed 直接返回空）。支持从本机读取（`lib/local/zcode.js` 解密 `~/.zcode/v2/credentials.json` 的 `zcodejwttoken`，兼容明文 / `enc:v1` / `enc:v2:env` / `enc:v2:os`）。
- `minimax`：`GET/POST {origin}/minimax-cloud/api/v1/signin/{status,claim}?timezone_id=<IANA>`，必须带 `x-timestamp` 与 `x-signature = md5(时间戳 + 盐 + 请求体)`；`agent.minimax.io` 会 307 跳到 `agent.minimaxi.com`，因此自行跟随重定向并保留 `Authorization`（交给 fetch 跟随会丢 token）。`region=cn` 用 `agent.minimax.cn`。签到表 `status`：2 可领、3 已领；`claim_result`：1 成功、2 今天已领。支持从本机读取（`lib/local/minimax.js` 读 `~/.minimax/auth/<env>/<region>/mcode-public/auth.json`，取过期时间最晚的一条并只读不刷新）。
- 平台内部接口随时可能改版，适配器只依赖抓到的请求形态；失效时优先修改对应适配器文件，不要在路由层做平台特判。

## 4. HTTP API 概览

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/status` | 调度状态 `{ enabled, scheduleTime, retryIntervalMinutes, maxAttempts, nextRunAt, pending }` |
| GET | `/api/platforms` | 已注册平台元信息与 `credentialSchema` |
| GET | `/api/accounts` | 账号列表（按适配器 schema 通用脱敏，含 `lastCheckin`） |
| POST | `/api/accounts` | 通用添加账号 `{ platform, name?, credential }`（按 schema 校验并去重） |
| PUT | `/api/accounts/:id` | 更新已有账号 `{ name?, credential? }`（判重排除自身，冲突返回 409） |
| DELETE | `/api/accounts/:id` | 删除账号 |
| POST | `/api/accounts/:id/checkin` | 手动签到单个账号（内部走 `scheduler.runOne`，同时更新 `lastCheckin` 与写入历史） |
| POST | `/api/accounts/:platform/local` | 从本机客户端读取登录态并添加账号（仅 `readLocalCredential` 平台：`trae`、`zcode`、`minimax`） |
| POST | `/api/accounts/:id/refresh-local` | 从本机客户端一键刷新已有账号凭证（同上平台） |
| POST | `/api/bind/workbuddy/start` | 发起 WorkBuddy 扫码绑定（可选 `accountId` 表示为已有账号重绑续期，进行中的会话上限 2 个） |
| GET | `/api/bind/workbuddy/status/:sessionId` | 轮询扫码绑定状态、二维码截图与 `updated` 标记 |
| POST | `/api/bind/workbuddy/cancel/:sessionId` | 取消进行中的扫码绑定并关闭浏览器上下文 |
| POST | `/api/checkin/all` | 手动触发全部账号签到（自动任务进行中会等待并补签剩余账号，返回覆盖全部账号的结果） |
| GET | `/api/history` | 最近 50 条签到历史 |
| GET | `/api/stats?days=7\|30` | 签到统计（成功率、每日趋势、按平台/账号拆分；只统计历史中实际存在的记录，非法 `days` 回退 7 天） |
| GET | `/api/settings` | 读取通知与调度设置（`secret` 字段仅返回 `configured: boolean`，不回显明文） |
| POST | `/api/settings` | 保存通知和/或调度设置（支持独立更新；通知 `secret` 留空保持原值；调度参数严格校验） |
| POST | `/api/notify/test` | 使用已保存配置发送测试通知 |

## 5. 如何新增平台适配器

1. 在 `lib/adapters/` 下新建 `<platform>.js`，导出以下结构：

```js
'use strict'

module.exports = {
  id: 'example',                 // 唯一标识，写入 account.platform
  name: 'Example',               // 展示名称
  description: '简短说明',        // 前端平台卡片说明
  credentialSchema: [
    { key: 'cookie', label: 'COOKIE', required: true, placeholder: '粘贴 Cookie' },
  ],
  // 可选：同平台判重键，返回相同字符串时 POST /api/accounts 返回 existing: true，PUT 冲突返回 409
  dedupeKey: (credential) => credential.cookie,
  // 可选标记：supportsLocalRead / bindSupported
  async checkin(credential) {
    // 必须返回统一结构：
    // { ok: boolean, expired: boolean, already?: boolean, message: string }
    return { ok: true, expired: false, message: '签到成功' }
  },
}
```

2. 在 `lib/adapters/index.js` 中 `register(require('./<platform>'))`，并将新文件加入 `package.json` 的 `check` 脚本。
3. 如需发外部 HTTP 请求，必须设置超时（如 `AbortSignal.timeout(20000)` 或 Playwright `timeout`）。
4. 如需浏览器上下文，必须通过 `getSharedBrowser()` 获取实例并在 `finally` 中关闭 `ctx`（切勿关闭共享 `browser`）。

## 6. 安全红线与开发规范

- **敏感数据保护**：严禁读取、打印、截图、上传或提交本项目 `data/` 下的真实凭证、Cookie、Token 与通知密钥；本机客户端凭据的使用边界见 6.1。
- **本机防 CSRF**：`server.js` 对所有非 `GET/HEAD/OPTIONS` 请求校验 `Origin` 必须与本机 `Host` 同源，不要放宽跨域策略。
- **异步错误兜底**：Express 4 中所有 `async` 路由必须用 `wrap(...)` 包装，防止未捕获 rejection 导致进程崩溃。
- **防 XSS**：前端 `public/app.js` 中所有动态插入 HTML 的文本与属性必须经过 `esc()` 转义。
- **代码风格**：
  - CommonJS + 文件首行 `'use strict'`。
  - 2 空格缩进、单引号、无分号，与现有代码保持一致。
  - 注释使用简洁中文，重点说明设计原因与边界条件。
- **文档同步**：完成阶段性功能、架构调整或 API 变更后，同步更新 [PROGRESS.md](./PROGRESS.md) 与本文件。

### 6.1 敏感信息禁止上传仓库（硬性红线）

- **绝对禁止提交、推送、上传或外发**：`data/` 与 `data*/`（`accounts.json` / `settings.json` / `history.json` / `state.json`）、`logs/`、`*.log`、`.env` 与 `.env.*`、`.trae/`（MCP 配置常带密钥）、`node_modules/`、任何截图或导出文件。以上已在 [.gitignore](./.gitignore) 中忽略，**不要改动这些忽略规则**来「图方便」。
- **本机客户端凭据只在本机内存中使用，禁止落盘与非必要外发**：
  - Trae：`scripts/decrypt-token.js` 解出的 `token` / `deviceId`；
  - ZCode：`~/.zcode/v2/credentials.json` 的 `zcodejwttoken` 及系统钥匙串里的 `ZCode Credential Encryption` 密钥；
  - MiniMax Code：`~/.minimax/auth/<env>/<region>/mcode-public/auth.json` 的 `accessToken` / `refreshToken`；
  - Qoder：个人访问令牌（PAT）。
  这些值不得写入日志、注释、测试快照、`docs/`、issue、聊天记录或任何外部服务；调试时最多输出长度或布尔值（如 `tokenLength=255`）。
- **测试与验证**：所有测试必须使用临时 `DATA_DIR`，禁止对默认 `data/` 做写操作；禁止在测试里断言凭据原文。
- **提交前自检**（每次 `git add` 后执行）：
  - `git status --short` 确认没有 `data/`、`logs/`、`.env*`、截图等未跟踪文件被加入；
  - `git diff --cached --stat` 复核改动范围，必要时 `git diff --cached` 逐行确认；
  - 发现敏感文件已进入暂存区：`git restore --staged <file>` 后从工作区删除，不要直接提交。
- **一旦误提交**：删除文件并不能消除历史中的泄露，必须立即在对应平台**轮换凭证/密钥**（重新登录客户端或重新生成 PAT），再清理历史（`git filter-repo` 等），并把事件记录到 [PROGRESS.md](./PROGRESS.md) 的技术债里。

## 7. 常用命令与测试验证规范

```bash
# 启动服务（默认 http://127.0.0.1:3000）
npm start

# 使用自定义端口与隔离数据目录启动（开发调试推荐）
PORT=3999 DATA_DIR=/tmp/checkin-dev node server.js

# 全量语法检查（后端 + 前端 JS + 脚本）
npm run check

# 运行自动化测试套件（隔离临时目录，不触碰真实 data/）
npm test

# 手动运行 Trae 本机凭证提取脚本
npm run extract:trae

# 注册 / 卸载 Windows 计划任务常驻（登录自启、隐藏窗口、崩溃自动重启）
npm run service:install
npm run service:uninstall
```

### 常驻运行（Windows 计划任务）
- `npm run service:install` 注册计划任务 `AutoCheckinServer`：登录后由 `wscript.exe` 隐藏启动 `node server.js`，输出追加到 `logs/service.log`（已在 `.gitignore` 中忽略）。
- 任务设置为不限执行时长、异常退出一分钟内最多重启 3 次；改端口用 `powershell -ExecutionPolicy Bypass -File scripts/service/install.ps1 -Port 3999`。
- 卸载只删除计划任务，不动 `data/` 与 `logs/`；若服务仍在运行需手动结束对应 node 进程。

### 验证注意事项
- **禁止直接对默认 `data/` 目录执行写操作测试或启动测试服务**：服务启动后会自动运行 `scheduler.start()` 补签，可能触发真实账号签到或污染 `state.json`/`history.json`。
- 新增功能或修复缺陷后，必须执行 `npm run check && npm test` 确保全绿，并在 `test/` 中补充对应回归用例。
