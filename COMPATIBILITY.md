# 兼容性与一次性 Profile 验证（Compatibility & Disposable-Profile Evidence）

> 本文件记录 **本 fork**（面向 DeepSeek Harness 0.2.2-rc.5 的适配版）的兼容性声明，以及
> 对应的**一次性 DSH_HOME + 独立 Profile** 安装/启动证据。
> 上游仓库只声明 `>=0.1.0-rc.8 <0.2.0`；0.2.x 的破坏性变更见 README「与上游的差异」。

## 版本范围

- **DSH 范围**：`>=0.2.2-rc.5`（`package.json` 的 `engines.dsh`；0.2.1-alpha.3 起兼容性检查以
  `engines.dsh` 为准，缺失时才回退 `@deepseek-ai/dsh*` peerDependencies，且不再读取
  `dsh.compatibility` 字段）。
- **Node.js 范围**：`>=24.9.0`（DSH 0.2.1-rc.2 起要求 Node 24.9+，不再支持 Node 22）。
- **验证目标版本**：`0.2.2-rc.5`（npm 官方 CLI 包 `@deepseek-ai/dsh@0.2.2-rc.5`）。
- **不兼容 0.1.x**：本 fork 使用 `sessionPersistence.stat` + `session/event`，二者属于 0.2.x 接口。
- **安装期依赖**：微信/QQ 通道无第三方运行时依赖（host `fetch` + Node 全局 `WebSocket`），安装不会触发任何第三方构建脚本；飞书 SDK `@larksuiteoapi/node-sdk` 是可选 peerDependency，需要飞书时再在 profile 内单独安装（见 README「依赖」）。

## 一次性 Profile 验证方法

验证在隔离目录中进行，**不触碰**用户 `~/.dsh`、桌面版 profile 与任何真实账号：

1. 隔离目录安装官方 CLI：`npm i @deepseek-ai/dsh@0.2.2-rc.5`；另装 `pnpm@9`
   （`dsh plugin` 会转发给 PATH 上的 pnpm）。
2. 设置 `DSH_HOME=<隔离目录>/_testhome`，用 shipped web 模板初始化独立 profile：
   `dsh --profile fork --from-default-profile web --dump-config`。
3. 安装本包：`dsh plugin --profile fork add -w file:<本仓库路径>`
   （profile 的 `pnpm-workspace.yaml` 含 `packages: [.]`，需 `-w`）。
4. 组合检查：`dsh --profile fork --dump-config` 末尾出现
   `# == dsh-omni-bridge` / `- id: dsh-omni-bridge`。
5. 启动：`dsh --profile fork --no-open --port 14799`，日志出现
   `[bridge] Omni Bridge host ready (DSH 0.2.x)` 与 `dsh web: <tokenized URL>`。
6. 浏览器半区：抓取 `index.html` 的 `globalThis["__DSH_BOOT__"]`，包含条目
   `{"id":"dsh-omni-bridge","inject":["@deepseek-ai/dsh-client-ui-settings"]}`；
   请求其 combo bundle 返回 200（约 12 KiB，含 `settings.section` 与 `/omni-bridge/get-config`）。
7. Host RPC：`GET /omni-bridge/get-config` 返回 200 JSON；`POST /omni-bridge/set-config`
   写入 `$DSH_HOME/omni-bridge-config.json`（用户 `~/.dsh` 无同名文件产生）。
8. 子进程网关：用假凭据启用 QQ 并 `POST /omni-bridge/qq-restart`，日志依次出现
   `[bridge] QQ 网关子进程已启动`、`[bridge] QQ stderr: no-token:{"code":100007,...}`、
   `[bridge] QQ 网关退出`——证明 0.2.x `subprocess.spawn` 的显式 stdio spec、行泵与 fetch 均生效。
9. 全套能力：`POST /omni-bridge/ensure-agent {"channel":"feishu"}` 新建会话后
   `POST /omni-bridge/diag-turn` 强制一轮，读取会话日志确认 `session.agentPreset=standard`、
   系统提示词含桥接段落（`hasBridgePrompt=true`）、`request/header.tools` 从 30 个 root 级工具
   提升到 31 个（隔离 profile；桌面 profile 含 MCP/ops 共 61 个）。
10. 客户端半区单测：在 vm 沙箱里用 stub `window.__ModuleLoader__`/`document`/`react` 执行
    `lib/client.js`，插槽注册参数为 `{name:'settings.section', id:'omni-bridge', order:60,
    label:()=>'远程桥接'}`，组件首渲染返回占位符且样式节点已挂载。
11. 清理：删除一次性 `DSH_HOME` 目录即回滚；未在 profile 外写入状态。

## 结果

| DSH 发行版 | 状态 | install | start（宿主 apply 日志） | web boot graph | host RPC | 子进程网关 |
| --- | --- | --- | --- | --- | --- | --- |
| `0.2.2-rc.5` | compatible | ✅ `plugin add` exit 0，`+ dsh-omni-bridge 0.9.3`（微信/QQ 零第三方依赖，无被拦截的构建脚本） | ✅ `[bridge] Omni Bridge host ready (DSH 0.2.x)` | ✅ 条目 + bundle 200 | ✅ get/set-config；`diag`/`ensure-agent`/`diag-prompt`/`diag-media`/`diag-ask`/`diag-command` | ✅ QQ 网关拉起/退出日志；preset 挂载后工具数 31（隔离）/ 61（桌面）；微信图片/文件双向收发；steer 插入；答题/审批桥；通道绑定与 /list（仅主对话，8 工作区分组）/list here/bind/unbind/status 实测通过 |

## 环境

- Windows；Node.js `v24.14.1`；pnpm `9.15.9`；DSH CLI `0.2.2-rc.5`。
- 验证日志（一次性生成，未提交）位于隔离测试目录的 `logs/`：
  `npm-install.log`、`pnpm-install.log`、`plugin-add-liveworktree.log`、
  `plugin-add-baseline.log`、`fork-web*.log`、`fork-index2.html` 等。

## 未验证 / 已知限制

- **真实第三方消息收发未验证**：需要微信 ClawBot 扫码、QQ 开放平台机器人、飞书自建应用的
  真实凭据与外部网络服务；本表只证明 bundle 安装、宿主 apply、web 半区组合与本地 RPC。
- **真实浏览器中的设置页渲染未验证**：需要浏览器控制；组合图、bundle 内容与客户端单测
  已覆盖注册参数，但「设置页出现远程桥接卡片」的像素级结果仍需人工在 GUI 中确认。
- 桌面版（Electron）宿主与 CLI 宿主共享同一套 0.2.2-rc.5 接口；本验证在 CLI 宿主完成。
  桌面版下子进程使用 `process.execPath + ELECTRON_RUN_AS_NODE=1`，与 CLI 的 `node` 分支不同。

## 上游基线对比

上游 v0.3.0 在 0.2.2-rc.5 上**可以安装**（0.2.x 兼容检查只读 `engines.dsh`/peerDependencies，
不读 `dsh.compatibility`，因此未被拒），但运行时不满足 0.2.x 接口
（`sessionPersistence.readFrom` 不存在、`dsh.client.inject` 引用了运行时不存在的
`@deepseek-ai/dsh-client-ui-slots`），因此需要本 fork 的适配。

## 维护约定

修改插件代码后若引入新的 DSH 服务依赖或变更 Node 要求，应按上述方法在受影响的 DSH
发行版上重跑验证，并同步更新本表与 `package.json` 的 `engines.dsh` / `dsh.compatibility`。

## 桌面版（Electron，0.2.2-rc.5）安装实测

- 通过插件管理后端安装本地 bundle `0.9.3`：`application=applied`（HMR 生效，无需重启），
  profile `package.json` 增加 `dsh-omni-bridge` 依赖与 `dsh.profile.bundles` 条目。
- `GET /omni-bridge/diag` 返回部署默认模型路由
  `{"provider":"deepseek-account","model":"deepseek-flash","reasoningEffort":"max"}`，
  `POST /omni-bridge/ensure-agent {"channel":"weixin"}` 返回 `live=true`（桥接会话创建成功）。
- 微信扫码登录已在真实桌面 profile 完成（`get-config` 显示 `hasBotToken=true`、`botId` 为
  `...@im.bot`），扫码后消息 → Agent → 回复中继已跑通一次完整 Turn（`relayCount` 增长）。
- **全套能力验证**：`POST /omni-bridge/diag-prompt {"channel":"weixin"}` 显示
  `hasBridgePrompt=true`、`toolCount=61`（preset 工具 + MCP 桌面控制/Blender + `ops_*`），
  相比未挂 preset 时的 30 个 root 级工具显著补全；会话系统提示词 11898 字符。
- **媒体链路（0.5.x）**：`getuploadurl → AES-128-ECB(PKCS7) → CDN upload →
  sendmessage(image_item/file_item)` 与入站 CDN 下载解密已实现；在桌面版实测
  `POST /omni-bridge/diag-media` 发送 `icon.png`（图片）与 `app-update.yml`（文件）
  均返回 `{"ok":true,"channel":"weixin","status":200}`，用户微信端确认收到。
- **入站前缀（0.5.1）**：账号主人的消息前缀为 `[微信]`，其他被放行发送者为
  `[微信|xxxxxx]`；实测新消息以 `[微信|diag] prefix-check` 入库（非主人分支），
  主人分支由下一轮真实微信消息验证。
- **运行中插入（0.6.0）**：`agent.status === 'running'` 时入站消息走 `agent.steer()`，
  空闲时走 `agent.followup()`；`diag.deliveries` 暴露两类投递计数。实测：先投递一条
  20 秒长任务（followup +1），7 秒后再投一条 → `deliveries` 变为
  `{followup:3, steer:1}`，确认第二条以 steering 插入当前轮。
- **分发 tarball（0.9.3）**：`npm pack` 产物 `dsh-omni-bridge-0.9.3.tgz`（44 KB / 143 KB 解包，10 个文件）
  在一次性 profile 中 `dsh plugin --profile dist add -w file:.../dsh-omni-bridge-0.9.3.tgz`
  安装成功，`--dump-config` 出现插件层，启动 web 后日志出现
  `[bridge] Omni Bridge host ready (DSH 0.2.x)`，`/omni-bridge/diag` 正常返回。
- **答题/审批桥（0.7.0）**：`user-questions/request` 与 `approval/request` waterfall
  在桥接会话上把问题/审批发到微信，并把下一条入站文本作为答案（数字/文字、同意/拒绝，
  5 分钟超时回退 `next()`）。`diag.qa` 暴露 `pending`/`last`，`diag-ask` 可发测试选择题；
  smoke 覆盖了非桥接会话与无接收人时回退 `next()` 的路径。真实手机作答待用户回一条消息后验证。
- **通道绑定会话（0.8.0）**：`channels.<ch>.sessionId` 可把通道指向任意已有会话。
  桌面版实测：把 weixin 绑定到 `omni-bridge-qq` → `diag.channels.weixin.sessionId`
  变为该 id、`ensure-agent` 返回 live、`liveSessions` 中该会话 `bridged=["weixin","qq"]`；
  清空绑定后恢复为独立 `omni-bridge-weixin`。`liveSessions` 还会列出 GUI 会话 id
  （实测看到两个 GUI 会话），便于选择绑定目标。
- 微信端到端的人工复测仍以用户手机发消息为准；自动验证覆盖到宿主 compose/apply 与工具清单。
