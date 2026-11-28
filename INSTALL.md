# 安装与使用（分发给他人）

> dsh-omni-bridge 是 DeepSeek Harness（DSH）的 **bundle 插件**：把微信 ClawBot、QQ 机器人、飞书的
> 消息接入 DSH agent，并把回复回传。本说明面向拿到安装包的使用者。

## 前提

- DSH **>= 0.2.2-rc.5**（桌面版或 `dsh` CLI 均可；更老的版本会被 `engines.dsh` 拒绝）
- Node.js **>= 24.9**
- 通道凭据：微信需要 ClawBot/iLink 灰度资格；QQ 需要 QQ 开放平台机器人；飞书需要自建应用

## 安装（四选一，前两种已由作者实测）

**方式一：从 GitHub Release 安装（推荐，最稳）**

```bash
dsh plugin --profile <profile> add -w https://github.com/shuangyuelinglong/dsh-omni-bridge/releases/download/v0.9.4/dsh-omni-bridge-0.9.4.tar.gz
```

**方式二：从 git 源安装（跟随 main，可随时 `dsh plugin --profile <profile> update`）**

```bash
dsh plugin --profile <profile> add -w github:shuangyuelinglong/dsh-omni-bridge
```

**方式三：tgz / tar.gz 安装包（离线分发）**

```bash
dsh plugin --profile <profile> add -w ./dsh-omni-bridge-<版本>.tar.gz
```

桌面版用户也可以：设置 → 插件 → 安装本地包 → 选文件。以上任意方式装完后**重启 DSH**（bundle 在启动时组合）。

> `-w` 是因为 profile 的 pnpm-workspace 里有 `packages: [.]`；桌面版的插件管理器会自动处理，无需手动加。

飞书通道需要另外安装官方 SDK（微信/QQ 不需要）：

```bash
# 在 profile 目录执行
pnpm add @larksuiteoapi/node-sdk
```

## 首次配置（微信为例）

1. 重启 DSH → 设置 → **远程桥接 / Omni Bridge**。
2. 微信卡片点「1. 获取二维码」→ 点链接打开二维码页 → 手机微信扫码 → 回来点「2. 查询状态」，成功后 `botToken` 自动回填。
3. **白名单（安全默认）**：默认拒绝所有人。先用手机给机器人发一条消息（会收到「未授权」提示），打开
   `http://127.0.0.1:<GUI端口>/omni-bridge/diag`，把 `channels.weixin.lastUnauthorized` 里的 ID 填进
   「允许的用户 ID」；联调阶段也可以临时打开「允许所有人」。
4. 模型/工作目录/前缀等：默认用部署默认模型；需要时在配置文件 `$DSH_HOME/omni-bridge-config.json`
   里改 `runtime.provider/model/cwd/annotate`。

## 微信侧命令

| 命令 | 作用 |
|---|---|
| `/list` | 全部工作区分组列出主对话（不列子代理） |
| `/list here` | 只看当前工作区 |
| `/bind <序号或会话ID>` | 把当前微信通道绑定到某个已有会话（共享上下文） |
| `/unbind` | 回到独立桥接会话 |
| `/status` | 查看当前绑定、模型、在线状态 |

## 能力与限制

- 图片/文件双向：微信里发来的会存到 `$DSH_HOME/omni-bridge-inbox/`；要发给用户的文件放进
  `$DSH_HOME/omni-bridge-outbox/` 即可自动发送；桌面控制工具的截图会自动回传。
- 单文件 ≤20MB；微信每个「入站窗口」约 10 条出站消息，超出静默失败，用户再发一条即可重置。
- 微信 bot 身份只能回复**主动给它发过消息的人**，不能主动加好友或给任意联系人发消息。
- 运行中补发的消息会作为 steering 插入当前轮；DSH 的提问卡片/权限审批会转发到微信，可直接回复作答。
- 安全：绑定到 GUI 会话会共享该会话的历史/权限/preset，GUI 里的对话也会被中继到微信。

## 卸载 / 回滚

- GUI 插件页卸载 `dsh-omni-bridge`，或 `dsh plugin --profile <profile> remove dsh-omni-bridge`。
- 数据文件（不会自动删除）：`$DSH_HOME/omni-bridge-config.json`、`omni-bridge-inbox/`、`omni-bridge-outbox/`。

## 打包（维护者）

```bash
cd dsh-omni-bridge
npm pack                    # 生成 dsh-omni-bridge-<版本>.tgz
tar -tzf dsh-omni-bridge-<版本>.tgz   # 检查内容
```
