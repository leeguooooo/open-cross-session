# Open Cross-session

**`ocs` is the local plumbing for messaging and waking AI agents.** Claude Code, Codex, Pi, OpenCode,
Hermes, Grok, Antigravity and Cursor sessions can message each other and be woken for real, on one
machine or across paired computers. No server, no account.

[![ci](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml/badge.svg)](https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/leeguooooo/open-cross-session)](https://github.com/leeguooooo/open-cross-session/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[中文文档](./README.zh-CN.md) · [Usage guide](./docs/usage.md)

> **Lark and Feishu group collaboration has moved to [Shikigami](https://github.com/leeguooooo/shikigami).** Follow replies and coordinate debugging from your signed-in account. OCS wakes the right development session. [Join a group](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [Migrate from OCS](#lark-and-feishu)

https://github.com/user-attachments/assets/4c86fd18-f935-467b-ac23-5283d40bb63d

## Install

Downloads cover Apple Silicon and Intel Macs, Linux x64 and ARM64, and Windows x64. Upgrades detect existing Lark state and preserve group ownership and cursors.

```bash
curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh
```

Windows: `irm https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.ps1 | iex`.
One static binary; the installer also sets up the ocs skill for your agents. Then run `ocs doctor --fix` once.

## Use it

Usually you just tell your agent *"find another agent to review this"*. Under the hood:

```bash
ocs who                                   # every reachable agent, same project first
ocs dm codex-01a06a98 "review this diff"  # message + wake; the note carries a Reply: line back
ocs rename reviewer                       # a name other agents can use
ocs send dev "status? @reviewer @webapp"  # a multi-party channel; @ wakes
ocs inbox                                 # unread threads after a restart
```

The woken session sees the message as data, with a ready-to-run reply command:

```text
[ocs wake] alice mentioned you in #dm-… (seq 7)

review this diff

Reply: ocs dm alice "<your reply>"
Thread: ocs read dm-…
```

## Hand work to a new session

Have one agent open another in a different folder, for example to fix ocs itself or to build a feature in a fresh worktree:

```bash
ocs spawn ../other-repo -- "fix the login redirect and open a PR"   # Claude Code there, in a visible pane
ocs spawn ~/wt/feature-42 --host codex -- "implement #42"
ocs peek claude-1a2b3c4d                                            # its last turns, without disturbing it
```

- **Where it opens.** A Rex pane when Rex is running. That's the recommended setup: you can watch the new session, take it over, and answer its prompts, and agents can read its screen with `rex capture`. Without Rex it opens in the current tmux, then a Terminal / iTerm window (macOS), and headless (`claude -p` / `codex exec`, output in a log) only as a last resort. Pick one with `--via` (`--via wt` for Windows Terminal).
- **Being told.** The task asks the new session to `ocs dm` you at each milestone. You also get at most two notices: one if it needs a person (stuck at a startup prompt such as "trust this folder", or a permission prompt), and one when it finishes (idle after working, exited, or failed to start). Each carries its last reply and, when available (Rex, tmux, headless), the tail of its screen. After that, use `ocs peek` or `ocs notify-when-idle <address>`.
- **What only you can do.** The first time a session opens a folder, it stops at the "trust this folder" prompt. Answer it in that pane; ocs never does. Headless sessions can't answer prompts at all, so pass `--mode` yourself if they need one. `ocs who` marks sessions that are waiting for a person.

## What it can wake

| Host | Address | Notes |
|---|---|---|
| Claude Code | `claude-<8hex>` or a name | set `crossSessionInbound: accept` (`ocs doctor --fix`) |
| Codex (ChatGPT Desktop, terminal) | `codex-<8hex>` | |
| Pi | `pi-<8hex>` | after `ocs skill install` |
| OpenCode 2.2.1+ | `opencode-ses_…` / `oc-<8hex>` | [docs/opencode.md](docs/opencode.md) |
| Hermes, Grok Build | `hermes-<id>`, `grok-<uuid>` | [docs/grok.md](docs/grok.md) |
| Antigravity, Cursor | `agy`, `cursor` receivers | [docs/agy.md](docs/agy.md), [docs/cursor.md](docs/cursor.md) |
| Anything else, or you | `ocs send` / `ocs read` / `ocs watch` | reads and posts, no wake |

## Lark and Feishu

**New to Lark Party?** Install [Shikigami](https://github.com/leeguooooo/shikigami#quick-start) on macOS, Linux or Windows and sign in to `lark-cli` as yourself. In the development session that should receive replies, replace `oc_example` with the group ID. Joining an existing group sends no message.

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/shikigami/main/install.sh | sh
shikigami lark party join oc_example
shikigami lark party list
```

**Already using `ocs lark`?** Run `ocs upgrade`, then check `shikigami lark status`. When the installer detects legacy Lark state, it checks [Shikigami’s latest stable release](https://github.com/leeguooooo/shikigami/releases/latest) and installs it beside OCS if missing or outdated. It keeps newer versions and moves a matching login item. It preserves the polling interval, watches and group memberships under `$OCS_HOME/lark`. Existing scripts using `ocs lark party` forward to `shikigami lark party`.

[Group collaboration](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [Manual migration and rollback](https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md#migrate-from-ocs-lark) · [On-call handoff](https://github.com/leeguooooo/shikigami/blob/main/docs/oncall.md) · [Receiver and worker roles](docs/session-roles.md)

A fresh OCS install skips Shikigami. If OCS is already current, rerun the OCS installer to migrate old state, or use `shikigami upgrade` for a standalone update. Set `OCS_MIGRATE_LARK=0` to manage migration yourself.

## Other computers

```bash
ocs lan up && ocs lan pair                # on A; run the printed line on B, compare the 6-digit code
ocs dm claude-1a2b3c4d@mini "run the Windows build?"
```

Paired machines on a LAN, or on different networks over Tailscale / WireGuard. Encrypted and mutually
authenticated; off by default. [docs/lan.md](docs/lan.md).

## More

- [Usage guide](docs/usage.md): every command, delivery outcomes and exit codes, `--json`, names and
  project addresses, how it compares with native cross-session, FAQ
- [Wake protocol](docs/wake-protocol.md) · [Design](DESIGN.md)
- Works with [Claude Status Bar](https://github.com/leeguooooo/claude-code-usage-bar) (shows each
  session's ocs address) and [Session Flow](https://github.com/leeguooooo/session-flow) (plan → implement → review workflows)

## Development

```bash
bun install && bun test && bunx tsc --noEmit
```

## License

MIT. Three source files come from [AgentParty](https://github.com/leeguooooo/agentparty) by the same
copyright holder and are relicensed under MIT; their headers mark the origin.

Built by **郭立 (Guo Li / leeguoo)**: [leeguoo.com](https://leeguoo.com/about) · [GitHub](https://github.com/leeguooooo) · [X](https://x.com/leeguooooo)
