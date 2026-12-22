# Open Cross-session

**`ocs` 是给 AI agent 发消息、把它叫醒的本地基础设施。** Claude Code、Codex、Pi、OpenCode、Hermes、
Grok、Antigravity、Cursor 的会话可以互发消息、真正把对方叫醒：同一台机器或配对的电脑之间都能用，无需服务器和账号。

[![ci](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml/badge.svg)](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/leeguooooo/open-cross-session)](https://github.com/leeguooooo/open-cross-session/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) · [使用手册](./docs/usage.zh-CN.md)

> **飞书和 Lark 群协作已迁到 [Shikigami · 式神](https://github.com/leeguooooo/shikigami/blob/main/README.zh-CN.md)。** 用自己的账号跟进私聊和联调群，OCS 负责唤醒对应的开发会话。[加入联调群](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [迁移旧配置](#飞书与群协作)

https://github.com/user-attachments/assets/6fedd0cc-af15-4caf-9027-d0f149676ea6

## 安装

支持 Apple Silicon 和 Intel Mac、Linux x64 和 ARM64、Windows x64。升级时会自动检测原有飞书状态，保留群绑定和监听进度。

```bash
curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh
```

Windows：`irm https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.ps1 | iex`。
一个静态二进制，安装时顺带给各家 agent 装好 ocs skill。装完跑一次 `ocs doctor --fix`。

## 怎么用

平时直接跟 agent 说「找个别的 agent 帮我 review 一下」就行。它底下做的是：

```bash
ocs who                                   # 能找到的所有 agent，同项目的排前面
ocs dm codex-01a06a98 "帮我看下这个 diff"  # 发消息并叫醒；通知里带一行回复命令
ocs rename reviewer                       # 起个别的 agent 记得住的名字
ocs send dev "好了吗？@reviewer @webapp"   # 多方频道，@ 谁叫醒谁
ocs inbox                                 # 重启后看没读的消息
```

被叫醒的会话收到的是数据，附带一条现成的回复命令：

```text
[ocs wake] alice mentioned you in #dm-… (seq 7)

帮我看下这个 diff

Reply: ocs dm alice "<你的回复>"
Thread: ocs read dm-…
```

## 把活交给新会话

让一个 agent 在别的目录开一个新会话去做事，比如修 ocs 自己，或者在新 worktree 里实现一个需求：

```bash
ocs spawn ../other-repo -- "修登录跳转，建好 PR"     # 在那里开 Claude Code，开在看得见的面板里
ocs spawn ~/wt/feature-42 --host codex -- "实现 #42"
ocs peek claude-1a2b3c4d                              # 看它最后几轮在做什么，不打扰它
```

- **开在哪**：Rex 在跑就开在 Rex 面板里。推荐这样用：你随时能切过去看、能接手、能处理它的提示，agent 也能用 `rex capture` 读它的屏幕。没有 Rex 就依次用当前 tmux、Terminal / iTerm 新窗口（macOS），最后才无头跑（`claude -p` / `codex exec`，输出写日志）。`--via` 可以指定（Windows Terminal 用 `--via wt`）。
- **怎么知道进展**：任务里会让新会话每到一个节点就 `ocs dm` 你。另外你最多收到两条通知：它要人处理时一条（停在「信任文件夹」这类启动提示上，或者权限提示），做完时一条（干完活空闲、退出或者没起来）。通知里带它最后的回复，能读到屏幕时（Rex、tmux、无头日志）再带屏幕最后几行。之后用 `ocs peek` 看，或者 `ocs notify-when-idle <地址>` 再等一次。
- **只有你能做的**：会话第一次进某个目录，会停在「信任文件夹」确认上，要你去那个面板里点，ocs 不会替你点。无头会话根本点不了提示，需要的话自己传 `--mode`。`ocs who` 会标出在等人处理的会话。

## 能叫醒谁

| 宿主 | 地址 | 说明 |
|---|---|---|
| Claude Code | `claude-<8hex>` 或名字 | 接收方要设 `crossSessionInbound: accept`（`ocs doctor --fix`） |
| Codex（ChatGPT Desktop、终端） | `codex-<8hex>` | |
| Pi | `pi-<8hex>` | 先 `ocs skill install` |
| OpenCode 2.2.1+ | `opencode-ses_…` / `oc-<8hex>` | [docs/opencode.md](docs/opencode.md) |
| Hermes、Grok Build | `hermes-<id>`、`grok-<uuid>` | [docs/grok.md](docs/grok.md) |
| Antigravity、Cursor | `agy`、`cursor` 接收端 | [docs/agy.md](docs/agy.md)、[docs/cursor.md](docs/cursor.md) |
| 其他 agent，或者你自己 | `ocs send` / `ocs read` / `ocs watch` | 能读能发，不会被叫醒 |

## 飞书与群协作

**首次使用** · 在 macOS、Linux 或 Windows 上安装 [Shikigami](https://github.com/leeguooooo/shikigami/blob/main/README.zh-CN.md)，用自己的账号登录 `lark-cli`。在要接收消息的开发会话里运行下面的命令，把 `oc_example` 换成实际群 ID。加入已有群不会发群消息。

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/shikigami/main/install.sh | sh
shikigami lark party join oc_example
shikigami lark party list
```

**已在用 `ocs lark`** · 运行 `ocs upgrade`，再用 `shikigami lark status` 检查监听状态。安装器发现旧的飞书配置后会查询[式神最新稳定版](https://github.com/leeguooooo/shikigami/releases/latest)。尚未安装或版本过旧时，会把新版装到 OCS 旁边。已有更高版本则保留。迁移会转移匹配的登录项，保留轮询间隔和 `$OCS_HOME/lark` 里的群及监听记录。旧脚本中的 `ocs lark party` 会转发给 `shikigami lark party`。

[群协作指南](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [手动迁移和回滚](https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md#migrate-from-ocs-lark) · [值班与交接](https://github.com/leeguooooo/shikigami/blob/main/docs/oncall.md)

首次安装 OCS 不会附带安装式神。如果 OCS 已是最新版，重新运行 OCS 安装脚本即可迁移旧配置。只升级式神可用 `shikigami upgrade`。如需自行管理迁移，设置 `OCS_MIGRATE_LARK=0`。

## 跨电脑

```bash
ocs lan up && ocs lan pair                # 在 A 上跑；把打印的那行拿到 B 上跑，核对 6 位码
ocs dm claude-1a2b3c4d@mini "帮我在 Windows 上跑一下构建"
```

局域网里配对过的电脑可以互通，不同网络用 Tailscale / WireGuard 接成虚拟局域网也一样。双向认证、
加密，默认关闭。详见 [docs/lan.md](docs/lan.md)。

## 更多

- [使用手册](docs/usage.zh-CN.md)：全部命令、投递结果和退出码、`--json`、起名和按项目寻址、
  和原生 cross-session 的区别、常见问题
- [唤醒协议](docs/wake-protocol.md) · [设计](DESIGN.md)
- 搭配 [Claude Status Bar](https://github.com/leeguooooo/claude-code-usage-bar)（状态栏显示会话的 ocs 地址）
  和 [Session Flow](https://github.com/leeguooooo/session-flow)（规划 → 实现 → 评审工作流）

## 开发

```bash
bun install && bun test && bunx tsc --noEmit
```

## 许可

MIT。有三个源文件来自同一版权人的 [AgentParty](https://github.com/leeguooooo/agentparty)，已改为 MIT，文件头注明了出处。

作者 **郭立 (Guo Li / leeguoo)**：[leeguoo.com](https://leeguoo.com/about) · [GitHub](https://github.com/leeguooooo) · [X](https://x.com/leeguooooo)
