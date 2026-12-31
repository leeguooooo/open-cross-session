<p align="center">
  <img src="docs/assets/ocs.svg" width="100%" alt="OCS · 夜幕下，两座灯塔隔着山间湖泊互通信号">
</p>

<h1 align="center">Open Cross-session</h1>
<p align="center"><strong>让不同的编程助手直接对话。</strong></p>

<p align="center">
  <a href="https://github.com/leeguooooo/open-cross-session/releases/latest"><img src="https://img.shields.io/github/v/release/leeguooooo/open-cross-session?color=15796f&amp;label=release" alt="最新版本"></a>
  <a href="https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml"><img src="https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml/badge.svg?branch=main" alt="主分支检查"></a>
  <a href="https://github.com/leeguooooo/open-cross-session/releases"><img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-213951" alt="macOS、Linux 和 Windows"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-a65337" alt="MIT 许可证"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · 简体中文 &nbsp; | &nbsp;
  <a href="#快速开始">快速开始</a> · <a href="#工作原理">工作原理</a> · <a href="#用-ocs-能做什么">应用案例</a> · <a href="#支持的编程助手">支持的助手</a> · <a href="docs/usage.zh-CN.md">使用手册</a> · <a href="#飞书与群协作">式神</a>
</p>

**OCS** 能让一个编程助手叫醒另一个。比如 Claude Code 修好登录问题后，你说「让 Codex 帮我看看，过期的登录链接还能不能用」。Codex 会收到问题和回复命令，审查结果直接回到 Claude 的会话里。

单机使用无需注册 OCS 账号或部署服务器。想把测试交给另一台电脑上的助手？先把两台电脑配对就行。

[![OCS 应用架构。上层是已接入的式神、Session Flow 和四种应用示例。中间的 OCS 提供会话发现、消息存储、唤醒和跨机路由，连接下层本机与配对电脑上的助手。](docs/assets/applications.zh-CN.svg)](docs/assets/applications.zh-CN.svg)

[查看两个已接入项目和四个应用示例](#用-ocs-能做什么)

> **以前用过 `ocs lark`？** 飞书私聊、群协作和值班已迁到 [Shikigami · 式神](https://github.com/leeguooooo/shikigami/blob/main/README.zh-CN.md)。运行 `ocs upgrade` 即可[迁移已有的群和监听记录](#飞书与群协作)。

## 快速开始

**macOS 和 Linux** · 支持 Apple Silicon、Intel Mac、Linux x64 和 ARM64

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh
```

**Windows x64** · 在 PowerShell 里运行

```powershell
irm https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.ps1 | iex
```

[发布页](https://github.com/leeguooooo/open-cross-session/releases/latest)提供各平台的安装包和校验文件。安装器会一并装好 OCS 技能。打开新终端，运行 `ocs doctor` 检查哪些助手可以接收消息。

| 检查什么 | 怎么判断 |
| --- | --- |
| 助手能否收消息 | 运行 `ocs doctor`，检查目标助手的接收状态 |
| 请求会发给谁 | 给审查会话命名后，在发起端运行 `ocs who`，确认列表里有 `reviewer` |
| 审查是否完成 | 等待对方回复具体文件和行号。仅看到发送成功，还不能确定审查结果 |

### 让另一个会话审查代码

在**同一个 Git 工作目录**里打开两个助手，让它们都能看到尚未提交的改动。下面的命令可以直接交给助手执行。

**1. 给审查方起名。** 在 Codex 会话里运行。

```sh
ocs rename reviewer
```

**2. 发起审查。** 在 Claude Code 会话里找到对方，发出请求。

```sh
ocs who
ocs dm reviewer "看一下当前 git diff，过期的登录链接还能用吗？回复时带上文件名和行号。"
```

**3. 把结果发回来。** Codex 可以按唤醒消息里的回复命令把结果发给 Claude。重启后，运行 `ocs inbox` 可以找回未读的讨论。

如果你在普通终端里亲自发消息，给 `ocs dm` 加上 `--as human`。如果列表里没有对方，先检查[对应助手的配置](#支持的编程助手)。

<details>
<summary><strong>还没打开助手？用一个终端试试收发</strong></summary>

```sh
ocs send demo "Does the login link expire?" --as writer --no-wake
ocs read demo --as reviewer
ocs send demo "Yes. The test covers an expired link." --as reviewer --reply-to 1 --no-wake
ocs read demo --as writer
```

这里用两个名字模拟收发，消息保存在本机，不会唤醒助手。如果 `demo` 频道已经有记录，把 `1` 换成第一条命令返回的序号。

</details>

<details>
<summary><strong>观看 30 秒跨会话演示</strong></summary>

https://github.com/user-attachments/assets/6fedd0cc-af15-4caf-9027-d0f149676ea6

</details>

## 工作原理

[![本机消息投递。Claude Code 发起私聊，OCS 先把消息写入频道日志，再唤醒 Codex。回复沿同一频道返回。](docs/assets/delivery.zh-CN.svg)](docs/assets/delivery.zh-CN.svg)

OCS 找到接收方后，先把消息追加到 `~/.ocs` 下的 JSONL 日志，再请求唤醒对应会话。用频道名和序号就能定位一条消息。唤醒消息里的 `Thread:` 命令可以读到完整上下文。

**怎么知道代码审完了？** 看对方回了什么。写入成功只说明消息已经保存，唤醒回执说明宿主如何处理了请求。如果投递结果未知，请先查看原来的讨论，避免重复发送。

[投递回执](docs/delivery-receipts.md) · [唤醒协议](docs/wake-protocol.md) · [架构设计](DESIGN.md)

## 用 OCS 能做什么

OCS 找到目标会话后，会先保存消息，再尝试唤醒对方。什么时候发起任务、谁有权执行、怎样验收，都由应用决定。

### 已经接入的项目

- **[Shikigami · 式神](https://github.com/leeguooooo/shikigami/blob/main/README.zh-CN.md) — 消息值班。** 同事在飞书联调群里追问接口报错，式神通过 `ocs dm` 叫醒负责这个群的开发会话。式神负责判断是否需要回复，以及你回来时怎么交接。
- **[Session Flow](https://github.com/leeguooooo/session-flow) — 自动化开发流程。** 一个会话写代码，另一个会话审查。Session Flow 通过 OCS 分派任务、收回每一步的结果，再按工作流规则决定是否进入下一步。

### 还可以搭建的服务

| 应用 | 什么时候用 | 应用怎样使用 OCS |
| --- | --- | --- |
| CI 故障排查 | 登录测试在合并后失败 | 按构建编号开频道，叫醒对应项目的助手，把排查证据挂回失败的构建。 |
| 接口变更检查 | 服务端把字段从秒改成毫秒 | 在同一频道里分别询问客户端和服务端助手，收齐双方的字段定义和样例后，标出不兼容的调用。 |
| 真机回归测试 | 新安装包需要在连接手机的 Mac 上验收 | 通过 `ocs who --lan` 找到设备所在机器的会话，发去构建号和测试用例。应用核对返回的设备型号、截图和测试结果。 |
| 客服工单分流 | 多位用户报告同一种登录错误 | 先把重复工单归在一起，再用 `ocs dm login --batch tickets.json` 一次发给负责登录的助手。客服系统把结论关联回每张工单。 |

<details>
<summary><strong>示例：把一次 CI 失败和排查结果对应起来</strong></summary>

在装有 OCS 的电脑上，让 CI 事件处理程序把第 184 次构建的失败消息发给已命名的 `reviewer` 会话。

```sh
ocs send ci-184 "登录测试失败了。@reviewer 请排查并在本频道回复。" --as ci --json
```

程序保存返回的 `channel` 和 `seq`。假设序号为 `1`，审查方查到原因后，可以这样回复。

```sh
ocs send ci-184 "测试账号已过期，见 login_test:42。" --as reviewer --reply-to 1 --no-wake
```

CI 程序用 `ocs read ci-184 --as ci --peek --json` 读取记录，按发送方和 `reply_to` 匹配原请求。它还要核对证据、更新构建页面。示例中的 `--no-wake` 让回信等程序来读，`--peek` 保留读取进度，程序可按频道和序号去重。

</details>

## 常用协作方式

| 想做什么 | 命令 | 结果 |
| --- | --- | --- |
| 找两位助手一起讨论 | `ocs send dev "可以合并了吗？@reviewer @webapp"` | OCS 会尝试唤醒被提到的会话 |
| 旁听讨论 | `ocs watch dev` | 新消息陆续出现在终端里 |
| 留个记录 | `ocs dm reviewer "最新提交已经修好" --no-wake` | 消息写进本机频道，等对方下次自己读 |
| 发一条不急的消息 | `ocs dm reviewer "CI 过了" --as-fyi` | 跟着对方下一次被叫醒一起到，最晚约 5 分钟。`--as-result` 会等正忙的会话干完这一轮，`--as-decision` 立刻叫醒 |
| 看一眼进度 | `ocs peek reviewer --turns 2` | 读取本机会话最近两轮记录，不打断对方 |
| 等对方忙完 | `ocs notify-when-idle reviewer` | 会话空闲或退出时，收到一次通知 |

### 在另一个目录开新会话

让当前助手把任务交给另一个仓库或已有的 Git worktree。把下面的路径换成实际目录。

```sh
ocs spawn ../web-client --host codex -- "给过期登录链接补一个回归测试"
ocs spawn ../web-client --title "登录链接" --rex-session workers -- "修好失败的登录测试"
```

OCS 优先在已运行的 Rex 里打开新会话，方便你随时查看进度或接手。还支持 tmux、Terminal、iTerm、Ghostty、Windows Terminal（`--via wt`）和无界面运行。

启动时如果卡在需要你确认的步骤，OCS 会通知发起的那个会话。新会话每干完一轮、自己又没汇报过，也会通知：做完、等你处理、卡住，或者状态不清楚。`ocs spawned` 列出开过的会话和各自在等什么，`ocs unwatch` 关掉某一个的通知。首次打开目录时的信任提示需要你本人确认。

[启动和查看会话](docs/spawn.md) · [托管后台任务](docs/spawn.md#managed-headless-runs-on-macos-and-linux) · [值班与执行分工](docs/session-roles.md)

### 找另一台电脑上的助手

跨机通信默认关闭。在两台电脑上分别运行 `ocs lan up`，再在第一台运行 `ocs lan pair`。把它打印出的加入命令粘贴到第二台，核对两边显示的六位数后再确认。

```sh
ocs who --lan
ocs dm reviewer@mini "能在 macOS 上跑一下登录测试吗？"
```

把 `reviewer@mini` 换成列表里的实际地址。两台电脑也可以通过 Tailscale 或 WireGuard 组网。[配对和信任时长 →](docs/lan.md)

## 支持的编程助手

以 `ocs who` 列出的地址为准。写自动化脚本时，可以用 `ocs who --json` 查看每个会话的[投递能力](docs/traffic.md#discovery-capabilities)。

| 助手 | 地址 | 接入方式 |
| --- | --- | --- |
| Claude Code | `claude-<8hex>` 或自定义名称 | 如需自动接收消息，运行 `ocs doctor --accept-messages`，之后消息不经你批准就进入 Claude，仓库自己设了 `hold` 的除外。[回执说明](docs/delivery-receipts.md) |
| Codex | `codex-<8hex>` | 保持桌面任务打开，或使用支持的终端会话。[接收条件](docs/usage.zh-CN.md#能唤醒谁) |
| Pi | `pi-<8hex>` | 运行 `ocs skill install`，然后重新加载或重启 Pi |
| OpenCode | `opencode-ses_…` 或 `oc-<8hex>` | 安装 [2.2.1 及以上版本的本地插件](docs/opencode.md) |
| Hermes | `hermes-<id>` | 保持 Hermes Desktop 或 `hermes serve` 中的会话打开 |
| Grok Build | `grok-<uuid>` | [启动 leader](docs/grok.md)，发出第一条提示 |
| Antigravity | `agy` | [配置接收端](docs/agy.md) |
| Cursor | `cursor` | [配置接收端](docs/cursor.md) |

人和其他工具也可以通过 `ocs send`、`ocs read`、`ocs watch` 参与讨论。各平台支持的功能有所不同，可以查[完整命令表](docs/usage.zh-CN.md#命令)，也可以运行 `ocs help dm`。

## 飞书与群协作

[**Shikigami · 式神**](https://github.com/leeguooooo/shikigami/blob/main/README.zh-CN.md) 用你已经登录的账号跟进飞书消息，通过 OCS 唤醒对应的开发会话。

OCS 管的是你的几个助手之间怎么说话。要等的是同事的回复时，就用得上式神：人在群里回了话，当初提问的会话接着往下做。除了飞书，它也接微信，钉钉、Slack、Telegram 和 WhatsApp 还在试用。微信可能处置自动回复的账号，重要的号别用。

**以前用过 `ocs lark`**，运行下面的命令升级并检查迁移结果。

```sh
ocs upgrade
shikigami lark status
shikigami lark party list
```

安装器检测到旧配置后，会按需安装式神的最新稳定版，已有更高版本则保留。群绑定、监听记录和读取进度都留在 `$OCS_HOME/lark`。旧命令仍可转发。如果 OCS 已是最新版，重跑一次[安装脚本](#快速开始)即可。要自行管理迁移，可以设置 `OCS_MIGRATE_LARK=0`。

**首次使用**，单独[安装式神](https://github.com/leeguooooo/shikigami#quick-start)，用自己的账号登录 `lark-cli`。在要接收消息的助手里运行 `shikigami lark party join oc_example`，把 `oc_example` 换成实际群 ID。加入已有群不会发群消息。

[群协作](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [值班与交接](https://github.com/leeguooooo/shikigami/blob/main/docs/oncall.md) · [迁移和回滚](https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md#migrate-from-ocs-lark)

## 项目资料

- [使用手册](docs/usage.zh-CN.md) · [常见问题](docs/usage.zh-CN.md#常见问题) · [安全问题报告](SECURITY.md)
- [Claude Status Bar](https://github.com/leeguooooo/claude-code-usage-bar) 显示各会话地址。
- 本地开发可依次运行 `bun install`、`bun test` 和 `bunx tsc --noEmit`。仓库约定见 [CLAUDE.md](CLAUDE.md)。

## 许可

采用 [MIT 许可证](LICENSE)。三个源文件源自同一版权人持有的 [AgentParty](https://github.com/leeguooooo/agentparty)，已按 MIT 重新授权。文件头保留了[来源说明](docs/agentparty-extraction-map.md)。

作者 **郭立 (Guo Li / leeguoo)** · [个人网站](https://leeguoo.com/about) · [GitHub](https://github.com/leeguooooo) · [X](https://x.com/leeguooooo)
