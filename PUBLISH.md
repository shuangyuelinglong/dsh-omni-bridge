# 上传到 GitHub（发布步骤）

本仓库已为 `shuangyuelinglong` 账号准备好：默认分支改为 `main`、本地提交身份已设置、
`package.json` 的 repository/homepage 已指向 `https://github.com/shuangyuelinglong/dsh-omni-bridge`。
GitHub 的 **SSH 认证已实测可用**（`ssh -T git@github.com` 返回 `Hi shuangyuelinglong!`）。

## 1. 建一个空的 GitHub 仓库

打开 <https://github.com/new?name=dsh-omni-bridge>：

- **Repository name**：`dsh-omni-bridge`
- **Description**：`DSH multi-channel bridge: WeChat ClawBot / QQ / Feishu → DeepSeek Harness agent`
- 可见性按需选 Public / Private
- **不要**勾选 Add a README / .gitignore / license（空仓库，否则首次 push 会冲突）

## 2. 推送（二选一）

**SSH（推荐，当前机器已验证可用）**

```bash
cd "D:\大肥鱼的新玩具\dsh-omni-bridge"
git remote add origin git@github.com:shuangyuelinglong/dsh-omni-bridge.git
git push -u origin main
```

**HTTPS（没配 SSH 的机器用这个，Git Credential Manager 会弹登录）**

```bash
cd "D:\大肥鱼的新玩具\dsh-omni-bridge"
git remote add origin https://github.com/shuangyuelinglong/dsh-omni-bridge.git
git push -u origin main
```

推送后确认：

```bash
git remote -v
git log --oneline -3
```

## 3. 打标签 + Release 上传安装包（推荐）

```bash
cd "D:\大肥鱼的新玩具\dsh-omni-bridge"
git tag -a v0.9.4 -m "dsh-omni-bridge 0.9.4"
git push origin v0.9.4
```

然后在 GitHub 仓库 → **Releases → Draft a new release**：

- Tag：`v0.9.4`
- Title：`dsh-omni-bridge 0.9.4`
- 上传附件：`dist/dsh-omni-bridge-0.9.4.tgz`（先 `npm pack` 生成）
- 正文可贴 README 的「安装」段 + 更新说明（/list 过滤子代理与归档会话）

## 4. 仓库配置（可选但建议）

- About 里的 Description、Topics：`dsh`, `deepseek-harness`, `wechat`, `clawbot`, `qq`, `feishu`, `dsh-plugin`
- 说明这是社区 fork（README 已注明），保留上游 MIT LICENSE 与署名
- 若要别人用 GitHub 直装：`dsh plugin --profile <p> add -w github:shuangyuelinglong/dsh-omni-bridge`

## 5. 发布到 npm（可选）

```bash
cd "D:\大肥鱼的新玩具\dsh-omni-bridge"
npm login          # 用 npm 账号登录
npm publish        # 包名 dsh-omni-bridge 当前未被占用
```

发布后别人可直接：

```bash
dsh plugin --profile <p> add -w dsh-omni-bridge@0.9.4
```

## 常见问题

| 现象 | 处理 |
|---|---|
| `Permission denied (publickey)` | 确认 `~/.ssh/id_ed25519.pub` 已加到 GitHub → Settings → SSH keys；`ssh -T git@github.com` 自测 |
| `remote origin already exists` | `git remote set-url origin <新地址>` 或先 `git remote remove origin` |
| 首次 push 后默认分支不是 main | 仓库 Settings → General → Default branch 切到 `main` |
| 想推私有仓库 | 地址不变，建仓时选 Private 即可 |
