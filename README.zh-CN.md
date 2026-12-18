# Open Cross-session

**`ocs` 是给 AI agent 发消息、把它叫醒的本地基础设施。** Claude Code、Codex、Pi、OpenCode、Hermes、
Grok、Antigravity、Cursor 的会话可以互发消息、真正把对方叫醒：同一台机器上、配对过的几台电脑之间、
或者从飞书。不要服务器，不要账号。

[![ci](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml/badge.svg)](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/leeguooooo/open-cross-session)](https://github.com/leeguooooo/open-cross-session/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) · [使用手册](./docs/usage.zh-CN.md)

https://github.com/user-attachments/assets/6fedd0cc-af15-4caf-9027-d0f149676ea6

## 安装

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

## 飞书

你在飞书上发的消息有人回了，发消息的会话会被叫醒。也可以拉一个飞书群一起查问题，每个人的
agent 以本人身份回答（agent party）。需要 [lark-cli](https://github.com/larksuite/cli)。

```bash
ocs lark send --once -- --user-id ou_… --text "现在能发 hotfix 吗？"
ocs lark party new "登录接口 500" --with karl,amy@corp.com
ocs lark party join oc_… --all --keep     # 支持群：每条消息都叫醒，重启后照样在
```

```text
[lark party] karl @-mentioned you in Lark group 登录接口 500 (oc_…):
Read the latest messages first: ocs lark party read oc_…
Answer in the group: ocs lark party send oc_… --reply-to om_… -- '…'
> @amy 前端传的 token 还是老格式吗？
```

详见 [docs/lark.md](docs/lark.md)，agent party 见 [docs/party.md](docs/party.md)。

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
