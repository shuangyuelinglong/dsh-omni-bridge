# dsh-omni-bridge（DSH 0.2.x 适配 fork）

Multi-channel message bridge for [DeepSeek Harness](https://github.com/deepseek-ai/DeepSeek-Harness) (DSH): route **WeChat (ClawBot/iLink)**, **QQ**, and **Feishu (Lark)** chat messages to a DSH agent, and relay the agent's replies back to the sender.

多通道桥接插件：把微信 ClawBot / QQ / 飞书的消息接入 DSH agent，并把回复回传给发消息的人。
远程操控 Agent。

> **Fork 说明**：本仓库基于上游 [baisama-cloud/dsh-omni-bridge](https://github.com/baisama-cloud/dsh-omni-bridge) `main`（v0.3.0，MIT）源码，适配当前 **DeepSeek Harness 0.2.2-rc.5**。上游只声明支持 `>=0.1.0-rc.8 <0.2.0`；0.2.x 的 Host/Client 接口有破坏性变更，上游代码在 0.2.x 下会出现会话不创建、回复只回第一条、配置页不出现等问题。适配点见文末「与上游的差异」。

## Channels

| 通道 | 收消息 | 发消息 | 凭据 |
|------|--------|--------|------|
| 微信 ClawBot | iLink 拉模式 (`/ilink/bot/getupdates`) | `/ilink/bot/sendmessage`（带 `client_id` + `base_info` + 回传 `context_token`） | `botToken`（扫码登录） |
| QQ | 官方网关 WebSocket（长连接） | `POST /v2/users|groups/{openid}/messages`（被动消息带 `msg_id`） | `appId` + `secret` |
| 飞书 | 官方 SDK 长连接（`@larksuiteoapi/node-sdk`，订阅 `im.message.receive_v1`） | `tenant_access_token` + `im/v1/messages` | `appId` + `appSecret` |

- 微信/QQ：**无默认 openid** —— 谁发消息就回谁；群内 @机器人 就回群里（被动消息）。
- 飞书：群内默认需 @机器人 才回复（`requireMention`），私聊始终回复。
- 每个通道一个独立 DSH 会话（`omni-bridge-<channel>`）。适配后回复取自 0.2.x 的 `session/event` 提交后事件流，不再轮询日志水位，因此不会出现「只有第一条回复」。

## 形式说明

以 **DSH 持久化 bundle** 形式提供（host + client 打进 profile，随 DSH 重启生效）：

- `lib/index.js` —— host 半区：三通道收发 + 会话桥接 + 配置读写，经 `webServer` 暴露 `/omni-bridge/*` RPC。
- `lib/client.js` —— client 半区：设置页「远程桥接」（微信/QQ/飞书三张卡片），`fetch` 调 host 路由。
- `lib/qq-ws.cjs` / `lib/feishu-ws.cjs` —— QQ / 飞书长连接子进程（由 host 用本进程同一 Node 运行时拉起，逐行输出 JSON 事件）。
- `cordis.patch.yml` —— bundle 层，把本包作为一行插入 profile。

## 安装（本地目录 / 离线可用）

前提：DSH **0.2.2-rc.5**、Node.js **>= 24.9**。

**方式一：CLI 安装（推荐）**

```bash
# 在 profile 目录之外执行；profile 名按需替换（桌面版一般是 desktop）
dsh plugin --profile desktop add file:D:/path/to/dsh-omni-bridge
```

**方式二：手动加入 profile**

1. 在 profile 目录（如 `~/.dsh/profiles/desktop`）执行：
   ```bash
   pnpm add file:D:/path/to/dsh-omni-bridge
   ```
   （微信/QQ 无第三方依赖；飞书需另装 `@larksuiteoapi/node-sdk`，见「依赖」）
2. 在 profile 的 `package.json` 的 `dsh.profile.bundles` 数组末尾追加 `"dsh-omni-bridge"`。
3. 重启 DSH。bundle 层在启动时组合，**必须重启**才生效。

**方式三：GUI 插件管理器**

设置 → 插件 → 添加/安装，选择本地目录或 GitHub 源；安装目标必须是 `package.json` 的 `dsh.profile.bundles`（bundle 形式），装好后重启。

## 兼容性

- **DSH 版本范围**：`>=0.2.2-rc.5`（`package.json` 的 `engines.dsh`，0.2.1-alpha.3 起以 `engines.dsh` 为准）。
- **Node.js**：`>=24.9.0`（DSH 0.2.1-rc.2 起不再支持 Node 22）。
- 已在 **0.2.2-rc.5** 上完成一次性 profile 的 install / start 验证，方法与证据见 [COMPATIBILITY.md](./COMPATIBILITY.md)。
- 不声明兼容 0.1.x：本 fork 使用了 `sessionPersistence.stat`、`session/event` 等 0.2.x 才有的接口。

## 依赖

- **微信 / QQ**：无第三方运行时依赖（只用 host 进程的 `fetch` 和 Node 全局 `WebSocket`），开箱即用。
- **飞书**：需要官方 SDK。本包把它声明为**可选 peerDependency**（默认不自动安装，避免把它的构建脚本带进安装流程）；启用飞书前在 profile 目录单独安装：
  ```bash
  pnpm add @larksuiteoapi/node-sdk
  ```
  未安装时飞书长连接子进程会退出并打印 `sdk-missing`，微信/QQ 不受影响。

`lib/feishu-ws.cjs` 通过 `require('@larksuiteoapi/node-sdk')` 加载 SDK，Node 从该脚本所在目录向上解析到 profile 的 `node_modules`；所以 SDK 是 profile 级依赖，装一次对 profile 内所有插件生效。

## 配置

配置文件为 `$DSH_HOME/omni-bridge-config.json`（`DSH_HOME` 未设置时即 `~/.dsh/omni-bridge-config.json`；POSIX 上目录 0700、文件 0600，Windows 上由用户目录 ACL 控制）：

```json
{
  "runtime": { "provider": "", "model": "", "cwd": "", "annotate": true },
  "channels": {
    "weixin": { "enabled": true, "botToken": "...", "defaultTarget": "", "allowedUsers": [], "allowAll": false },
    "qq":      { "enabled": true, "appId": "...", "secret": "...", "allowedUsers": [], "allowAll": false },
    "feishu":  { "enabled": true, "appId": "cli_...", "appSecret": "...", "requireMention": true, "allowedUsers": [], "allowAll": false }
  }
}
```

- `runtime.provider` / `runtime.model` 留空时，桥接会话使用部署默认模型（与新建会话一致）。若部署有多个模型，建议显式填写设置页「模型」里显示的 provider（如 `deepseek`）与 model id。
- `runtime.cwd`：自定义桥接会话的工作目录（留空用部署的 `sandboxPolicy.workspaceRoot`；只对新建会话生效，已有会话继续用它创建时记录的目录）。
- `runtime.annotate`：是否给入站消息加简短前缀（默认 `true`）：账号主人本人是 `[微信]`，其他被放行的发送者是 `[微信|xxxxxx]`（ID 尾号）；设 `false` 则只发原文。
- `channels.<channel>.sessionId`：**把该通道指向另一个已有会话**（GUI 正在聊的会话、另一个桥接会话、或任何已持久化会话 ID），留空则用独立的 `omni-bridge-<channel>`。绑定到 GUI 会话后，微信和 GUI 共用同一份上下文与历史，回复也会中继到微信。
- `channels.<channel>.preset`：新建桥接会话时使用哪个 Agent preset（留空用部署默认，例如 `standard`）。
- 设置页每个通道卡片也有「绑定已有会话 ID」输入框；`GET /omni-bridge/diag` 的 `liveSessions` 会列出当前可绑定的在线会话 id/状态/工作目录/preset。
- 设置页的改动会通过 `POST /omni-bridge/set-config` 写回该文件（原子覆盖为整份 JSON）。

### 发送者白名单（安全默认）

每个频道默认**拒绝所有入站消息**（`allowAll: false` 且 `allowedUsers` 为空时无人可用）。运营者二选一显式放行：

- `allowedUsers`：允许的发送者 ID 数组。微信用 `from_user_id`（如 `xxx@im.wechat`），QQ 单聊/群聊用成员 `openid`，飞书用 `sender_open_id`。未授权消息会收到一条「未授权」提示，同时最近的发送者 ID 会出现在 `GET /omni-bridge/diag` 的 `lastUnauthorized` 里（推荐用它复制 ID 后再填白名单）。
- `allowAll: true`：允许所有人（显式选择开放，不建议生产使用）。

设置页每个通道卡片也提供「允许的用户 ID（逗号分隔）」与「允许所有人」开关。

### 微信

1. 在设置页点「获取二维码」→ 手机扫码登录，自动回填 `botToken` 并启用通道。
2. `defaultTarget` 留空则回复私信者。

### QQ

1. [QQ 开放平台](https://bot.qq.com) 建机器人，拿 `appId` / `secret`。
2. 订阅「单聊消息」「群聊@消息」事件、开启被动消息权限。
3. 私信即回该用户；群里 @机器人 即回该用户。

### 飞书

1. [飞书开放平台](https://open.feishu.cn) 建「自建应用」，拿 App ID / App Secret。
2. 权限管理：添加 `im:message`（含 `im:message.group_at_msg`、`im:message.p2p_msg`、`im:message:send_as_bot`）。
3. 事件与回调：订阅方式选「使用长连接接收事件」，事件订阅添加 `im.message.receive_v1`。
4. 版本管理与发布：**创建版本并发布**（不发布权限和订阅不生效）。
5. 机器人加入会话/群。

## 使用

安装并重启后，设置页出现「远程桥接 / Omni Bridge」卡片（微信/QQ/飞书三张配置卡）。通道启用后，对应 IM 里给机器人发消息即进入 `omni-bridge-<channel>` 会话；Agent 的回复会实时回传到该渠道。

host 日志关键字：

- `[bridge] Omni Bridge host ready (DSH 0.2.x)`：host 半区 apply 成功。
- `[bridge] 会话就绪: omni-bridge-<channel>`：桥接会话已创建/恢复。
- `[bridge] unauthorized ... sender=<id>`：白名单未放行，用该 ID 填 `allowedUsers`。
- `[bridge] 微信轮询失败 / QQ 网关失败 / 飞书网关失败`：看下一条的错误详情。

## 作为远程电脑助手（默认行为）

桥接会话不是"裸模型"：创建/恢复时会把**部署配置的 Agent preset**（默认 preset，与 GUI 新建会话同一套组合）挂进该会话的 scoped context，因此它拥有与 GUI 会话一致的全套能力——文件读写、shell、web 搜索/抓取、子代理、skill、定时任务、MCP 服务器（桌面控制/Blender 等，取决于 profile 配置的 MCP）以及桌面版注入的 `ops_*` 工具。同时插件会给该会话注册一段桥接专用提示词，约定远程助手行为：

- 知道消息来自即时通讯（微信/QQ/飞书），回复会以纯文本发回手机，因此回复简短、先给结论、长内容分条；
- 屏幕截图/图片/文件无法回传给聊天软件，需要"让用户看到"时用文字描述关键内容；
- 每条消息带简短前缀 `[微信]`（主人本人）或 `[微信|xxxxxx]`（其他发送者，`runtime.annotate` 可关），模型能区分渠道与发送者；
- **运行中补发会自动插入当前轮**：助手正在执行时你又发微信，消息会以 steering 方式插进当前任务的下一个步骤（`[bridge] 会话运行中，已插入当前轮`），不会排队另起一轮；空闲时则正常开启新一轮。
- 删除/覆盖/外发、关机重启、支付、账号权限等高风险操作，先说明再等确认（提示词约束，不是强制沙箱）。

排查时可用 `POST /omni-bridge/diag-prompt {"channel":"weixin"}` 查看当前工具清单和系统提示是否含桥接段。

### 图片与文件（微信方向）

DSH 里的图片/文件是附件对象，不会自动变成 IM 文本；本 fork 实现了微信 iLink 的媒体链路（`getuploadurl` → AES-128-ECB 加密 → CDN 上传 → `sendmessage` 的 image/file item）：

- **Agent → 用户**：把文件或图片复制到 `$DSH_HOME/omni-bridge-outbox/`，插件每 3 秒扫描一次并发到最近一次对话；图片扩展名按图片消息发送，其它按文件消息发送；发完移到 `sent/`，失败留在原处重试（系统提示里已告知 agent 这个目录）。
- **截图自动回传**：桌面控制工具（`mcp__windows__Screenshot` / `Snapshot`）产生的截图会被插件自动发回微信（≤20MB）。
- **用户 → Agent**：微信里发来的图片/文件会下载并解密到 `$DSH_HOME/omni-bridge-inbox/`，消息正文带本地路径，agent 可用 `read_image`/文件工具继续处理。
- 限制：单文件 ≤20MB；微信对每个「用户入站窗口」大约只放行 10 条出站消息（超出静默失败，用户再发一条消息即可重置窗口）；出站媒体同样需要该对话的 `context_token`（插件在入站时记录并回带）。
- 手动验证接口：`POST /omni-bridge/diag-media {"path":"D:\\some\\file.png"}`（需要最近有微信入站消息，否则没有接收人）。

### 微信答题 / 审批（0.7.0）

桥接会话需要你确认或选择时，不用再跑到电脑前：

- **结构化提问**（DSH 的 `user-questions/request`，含 `ask_user_question` 工具）：插件把「问题 + 选项」发到微信，你直接回复数字或文字即可作答；多个问题会按顺序逐个问。5 分钟没回复会自动回退到电脑端 GUI 回答者。
- **权限审批**（`approval/request`）：把「工具 + 原因」发到微信，回复「同意 / 1」允许一次，「拒绝 / 0」拒绝；5 分钟超时同样回退 GUI。
- 答题期间你下一条微信文字会被当作答案消费（会自动回「已收到你的回答 ✅」），不会另起一轮；一次只挂一个待答题。
- 仅对桥接会话生效；QQ/飞书通道暂未接入答题桥，会回退到 GUI。
- 审批只在会话权限策略为「询问」时才会触发；策略是「从不询问」时不会有弹窗。
- 桥接提示词已让模型优先用普通文字提问，交互式提问属于兜底路径。
- 自检接口：`POST /omni-bridge/diag-ask` 会通过同一路径发一道测试选择题，结果看 `GET /omni-bridge/diag` 的 `qa.last`。

### 微信侧命令（选会话）

不用回电脑，直接在微信里发命令（支持中文别名，命令不会传给 agent，白名单用户可用）：

| 命令 | 作用 |
|---|---|
| `/list` / 「列表」 | **全部工作区分组显示**：当前工作区排最前，每组列出 3-4 个会话（运行中/空闲/存档 + 时间 + 标题 + 短 id + preset），组尾提示剩余数量；**不列子代理会话，也不列已归档会话** |
| `/list here` / 「当前」 | 只看当前工作区的全部会话（带标题，最常用的短列表） |
| `/list <关键词>` | 按工作区路径搜索，例如 `/list 研究`、`/list project` |
| `/bind 3` 或 `/bind session-xxxx…` | 把当前微信通道绑定到该会话（序号沿用最近一次 /list 的编号，也可用完整 id/唯一前缀） |
| `/unbind` / 「解绑」 | 取消绑定，回到独立 `omni-bridge-weixin` |
| `/status` / 「状态」 | 当前绑定、在线状态、preset、模型、已中继回复数 |
| `/help` / 「帮助」 | 用法 |

绑定会立即预热目标会话，之后的消息直接进入该上下文；绑定关系写入配置，重启后仍生效。

### 诊断接口（本地 loopback）

- `GET /omni-bridge/diag`：返回桥接会话实际使用的模型路由（`route`）、运行时（`runtime.cwd`/`annotate`）、各通道桥接会话配置（`sessionId`/`boundSessionId`/`preset`/`live`）、`liveSessions`（可绑定的在线会话列表）、最近被白名单拒绝的发送者 ID（`lastUnauthorized`）、已中继回复数（`relayCount`）、媒体与答题状态。
- `POST /omni-bridge/ensure-agent`，body `{"channel":"weixin"}`：立即创建/恢复该通道的桥接会话（微信配置好后不需要手动调用，这里用于排查）。
- `POST /omni-bridge/diag-prompt`，body `{"channel":"weixin"}`：返回该桥接会话最近一次提交的系统提示词长度/是否含桥接段落、**完整的工具名列表与数量**（用来确认"全套功能"是否生效）、消息计数。
- `POST /omni-bridge/diag-turn`，body `{"channel":"weixin","text":"..."}`：向桥接会话投递一条诊断消息，强制跑一轮（会消耗一次模型调用）。用于验证完整链路；没有模型凭据时会失败，属预期。
- 桌面版可以直接在浏览器打开 `http://127.0.0.1:<GUI端口>/omni-bridge/diag`（端口以启动日志 `dsh: web:` 为准）查看 JSON；控制台输出的中文日志在桌面版不一定可见，这些接口就是替代入口。

## 与上游的差异（0.2.x 适配点）

| 上游（0.1.x） | 本 fork（0.2.2-rc.5） | 原因 |
| --- | --- | --- |
| `export const inject` 同左 | 同左（`subprocess/agents/sessionPersistence/timer/sandboxPolicy`） | 服务仍在 |
| `sessionPersistence.readFrom(id, seq)` 轮询水位 | `sessionPersistence.stat(id)` 判存在 + `ctx.on('session/event', …)` 取 `assistant/message` | 0.2.x 持久化改为 handle API，`readFrom` 已移除 |
| `sessionPersistence.list()` 取 `h.id` | `stat(id)` | `list()` 返回 snapshot（id 在 `header.id`） |
| 每次 HTTP 调用起一个 `node -e` 子进程 | host 进程内 `fetch`（共用 `AbortSignal.timeout`） | 少一层子进程，去掉对 PATH 里 `node` 的依赖 |
| 配置读写也走 `node` 子进程 | `node:fs/promises` 直接读写（目录 0700/文件 0600） | 同上 |
| `subprocess.spawn` 的 QQ/飞书子进程只给 stdout | 显式 `stdin:'ignore'` + `stdout/stderr:'pipe'`，并用行缓冲消费 stdout | 0.2.x 的 spawn spec 不再补默认 stdio |
| 内联 `node -e` 的 QQ JSON 上报脚本 | 独立 `lib/qq-ws.cjs`（行为一致） | 避免超长内联字符串与 argv 偏移问题 |
| 拉子进程用裸 `node` | `process.execPath` +（桌面版）`ELECTRON_RUN_AS_NODE=1` | 桌面版 PATH 里不保证有 `node`，而 Electron 本体可当 Node 用 |
| `agent.followup({id, role, content, source:{kind:'plugin',…}})` | `followup({id, role:'user', content, source:{kind:'user'}})` | 0.2.x 的 `MessageSource` 是合并扩展的联合类型，不再有通用 `plugin` kind；IM 入站语义上就是用户输入 |
| `agents.create({sessionId, meta:{cwd}, agentOptions})` / `resume({resumeSessionId, agentOptions})` | 同左，但 `agentOptions` 仅在配置了 provider/model 时传；不再硬编码 `deepseek-official` / `deepseek-v4-flash` | 0.2.x 模型路由与部署默认值变化，硬编码会创建出无法推理的会话 |
| 裸 create（只有 root 组合工具，约 30 个） | create/resume 的 `setup` 里 `AgentPresets.resolve/mount` 挂部署默认 preset，并注册桥接提示词段；工具数提升到与 GUI 会话一致（桌面版实测 61 个，含 MCP 桌面控制/Blender/ops_*） | 0.2.x 的 GUI 会话能力由 per-session preset 组合提供，跳过 preset 会缺文件/Web/子代理等工具 |
| 入站消息只发原文 | 可配置简短渠道前缀（`[微信]` / `[微信\|xxxxxx]`，`runtime.annotate`） | 让模型知道渠道与发送者，便于远程助手场景判断，又不至于刷屏 |
| 无诊断接口 | `diag` / `ensure-agent` / `diag-prompt` / `diag-turn` | 桌面版看不到 host 日志，用 loopback JSON 接口排查 |
| `dsh.client.inject: [ui-settings, ui-slots]` | `[ui-settings]` | 0.2.2 运行时里没有 `dsh-client-ui-slots` 包，`dsh.client.inject` 是包级依赖边，必须指向真实存在的 client 包 |
| slot 注册带 `inject: () => ({})` 选项 | 去掉未知注册选项 | 0.2.x `settings.section` 注册字段为 `id/order/label` |
| `dsh.compatibility.dsh` 自定义字段 | 增加 `engines.dsh: ">=0.2.2-rc.5"`（并同步 `dsh.compatibility`） | 0.2.1-alpha.3 起兼容性以 `engines.dsh` 为准，缺失时回退 peer 依赖 |
| Node 22.13 | Node 24.9+ | DSH 0.2.1-rc.2 起只支持 Node 24.9+ |

## 已知限制

- **配置不在 profile 配置树里**：沿用上游的独立 JSON 配置文件（不是 `cordis.patch.yml`，不会破坏用户 patch）。若要上架官方插件市场，建议后续迁移到插件行 `Config` + `ctx.credentials` 存密钥。
- **密钥明文落盘**：`botToken` / `appSecret` 保存在本机 `0600` 文件里，未使用 DSH credentials 服务。
- **飞书 SDK 可选**：飞书通道需在 profile 内另装 `@larksuiteoapi/node-sdk`（可选 peer），微信/QQ 无此要求。
- **需要重启**：bundle 行在启动时组合；安装/升级后必须重启 DSH。
- **端到端未验证（自动）**：install/start 验证不包含真实微信/QQ/飞书凭据下的收发（需要外部账号与服务）；但本 fork 已在真实桌面 profile 上验证过模型路由、preset 挂载与微信扫码登录。
- **回复逐条转发**：一个 Turn 里每个带文本的 assistant 消息都会单独发一条 IM 消息（过程汇报 + 最终结果），长任务会产生多条消息。
- **插入/排队语义**：运行中收到的消息以 steering 插入，在下一个步骤边界被消费；如果助手正好处在最后一步，消息会留到下一轮开头（不会丢失）；空闲时则正常开启新一轮。
- **答题/审批桥限制**：仅微信通道；一次只能挂一个待答问题；答题窗口 5 分钟，超时回退到 GUI；审批在「从不询问」策略下不会触发。
- **绑定会话的副作用**：通道绑到某个已有会话后，该会话的历史/权限/沙箱/preset 都沿用原会话；GUI 里的对话也会被中继到微信；多个通道绑同一会话时会同时中继。想恢复独立上下文，把 `sessionId` 清空即可（下次按 `<channel>` 建新会话）。
- **媒体大小/配额**：图片/文件单条 ≤20MB；微信每个入站窗口约 10 条出站消息，超出会被服务端静默丢弃，需要用户再发消息重置窗口。
- **工作目录固定在会话创建时**：`runtime.cwd` 只影响新建会话；已有 `omni-bridge-<channel>` 会话继续使用创建时记录的 cwd。
- 飞书被动回复有时效（收到消息后需在平台限定时间内回复）。
- 飞书/QQ 长连接是独立子进程，异常退出后需在设置页点「重启网关」（或重启 DSH）。

## License

MIT，遵循上游。上游版权归 baisama-cloud；本 fork 的适配改动同样以 MIT 发布。
