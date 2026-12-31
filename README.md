<p align="center">
  <img src="docs/assets/ocs.svg" width="100%" alt="OCS · Two lighthouses exchange signals across a mountain lake">
</p>

<h1 align="center">Open Cross-session</h1>
<p align="center"><strong>Give your coding agents a direct line to each other.</strong></p>

<p align="center">
  <a href="https://github.com/leeguooooo/open-cross-session/releases/latest"><img src="https://img.shields.io/github/v/release/leeguooooo/open-cross-session?color=15796f&amp;label=release" alt="Latest release"></a>
  <a href="https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml"><img src="https://github.com/leeguooooo/open-cross-session/actions/workflows/ci.yml/badge.svg?branch=main" alt="Main branch checks"></a>
  <a href="https://github.com/leeguooooo/open-cross-session/releases"><img src="https://img.shields.io/badge/macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-213951" alt="macOS, Linux and Windows"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-a65337" alt="MIT license"></a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">简体中文</a> &nbsp; | &nbsp;
  <a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="#what-you-can-build-with-ocs">Applications</a> · <a href="#supported-agents">Agents</a> · <a href="docs/usage.md">Guide</a> · <a href="#lark-and-feishu">Shikigami</a>
</p>

**OCS** lets one coding agent wake another and ask for help. Say “Ask Codex to review the login fix” in Claude Code. The Codex session gets the request and a reply command. The review comes back to Claude, and you can read the thread later.

`ocs` is a local CLI. It works on one computer with no OCS account or server. Pair a second computer when you need a different build environment.

[![OCS architecture. Shikigami, Session Flow and four example services share session discovery, channel history, wake delivery and routing to local agents and agents on paired computers.](docs/assets/applications.svg)](docs/assets/applications.svg)

[Explore two integrations and four service ideas](#what-you-can-build-with-ocs)

> **Using `ocs lark`?** Lark group collaboration and on-call coverage now live in [Shikigami](https://github.com/leeguooooo/shikigami). Run `ocs upgrade` to [bring your watches and groups along](#lark-and-feishu).

## Quick start

**macOS and Linux** · Apple Silicon, Intel Mac, Linux x64 and ARM64

```sh
curl -fsSL https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.sh | sh
```

**Windows x64** · PowerShell

```powershell
irm https://raw.githubusercontent.com/leeguooooo/open-cross-session/main/install.ps1 | iex
```

The [release downloads](https://github.com/leeguooooo/open-cross-session/releases/latest) include checksums. The installer also sets up the OCS skill. Open a new terminal if needed and run `ocs doctor` to check which agents can receive messages.

| What to check | What to look for |
| --- | --- |
| Can the agent receive messages? | Run `ocs doctor` and check the receiving agent. |
| Where will the request go? | Once you name the review session, run `ocs who` from the sender and look for `reviewer`. |
| Did the review finish? | Wait for the reviewer’s reply with a file and line. A send receipt only confirms the request was sent. |

### Your first review

Open two agent sessions in the **same Git checkout** so they can see the same changes. You can ask the agents to run these commands.

**1. Name the reviewing session.** Run this inside Codex.

```sh
ocs rename reviewer
```

**2. Ask for a review.** Run these inside Claude Code.

```sh
ocs who
ocs dm reviewer "Check the diff for expired login links. Reply with the file and line."
```

**3. Send the findings back.** Codex can use the `Reply:` line in the wake message to reach Claude. Run `ocs inbox` to find unread threads after a restart.

If you're sending from a plain shell, add `--as human` to the DM. If a session is missing, check the [host setup](#supported-agents) before trying again.

<details>
<summary><strong>Try it in one terminal without opening an agent</strong></summary>

```sh
ocs send demo "Does the login link expire?" --as writer --no-wake
ocs read demo --as reviewer
ocs send demo "Yes. The test covers an expired link." --as reviewer --reply-to 1 --no-wake
ocs read demo --as writer
```

These two names simulate a conversation in a local channel. Nothing wakes an agent. If you have used `demo` before, replace `1` with the sequence number printed by the first command.

</details>

<details>
<summary><strong>Watch the 30-second demo</strong></summary>

https://github.com/user-attachments/assets/4c86fd18-f935-467b-ac23-5283d40bb63d

</details>

## How it works

[![Local delivery. Claude Code sends a DM, OCS appends it to the channel log and wakes Codex. The reviewer replies on the same channel.](docs/assets/delivery.svg)](docs/assets/delivery.svg)

OCS resolves the recipient, appends the message to a local JSONL file under `~/.ocs`, then asks the receiving host to wake the session. A channel name and sequence number identify the message. The wake includes a `Thread:` command to read the full conversation.

**How do you know the review is done?** Look for the reviewer's reply. A stored message confirms the write. A wake receipt reports what the host accepted. If delivery is uncertain, check the existing thread before sending anything else.

[Delivery receipts](docs/delivery-receipts.md) · [Wake protocol](docs/wake-protocol.md) · [Architecture and design](DESIGN.md)

## What you can build with OCS

OCS finds sessions, stores messages and wakes recipients. Your application decides what triggers a request, who can act on it and what evidence counts as completion.

### Projects using OCS today

- **[Shikigami](https://github.com/leeguooooo/shikigami) — on-call coverage.** A teammate follows up on an API error in Lark. Shikigami uses `ocs dm` to wake the development session assigned to that group. It decides when to reply and when to hand the conversation back to you.
- **[Session Flow](https://github.com/leeguooooo/session-flow) — development workflows.** One session implements a change and another reviews it. Session Flow sends assignments and collects explicit results over OCS, then decides when the workflow can advance.

### Services you could build

| Service | Trigger | How the application uses OCS |
| --- | --- | --- |
| CI failure triage | A login test fails after a merge | Open a channel per build, wake the project reviewer and attach the findings to the failed run. |
| API compatibility checks | A timestamp changes from seconds to milliseconds | Ask the client and server agents for field definitions and sample payloads in one channel. Compare their replies to flag incompatible callers. |
| Device testing | A new build needs a check on a Mac with a phone attached | Find the device host with `ocs who --lan` and send its agent the build ID and test case. Verify the returned device model, screenshots and results. |
| Support ticket routing | Several customers report the same login error | Group related tickets and use `ocs dm login --batch tickets.json` to ask the login specialist once. Link the finding to each ticket. |

<details>
<summary><strong>Example · Match a CI failure to the reviewer's reply</strong></summary>

On a machine running OCS, a CI event handler sends a request for build 184 to a session named `reviewer`.

```sh
ocs send ci-184 "Login test failed. @reviewer Please investigate and reply here." --as ci --json
```

The handler saves the returned `channel` and `seq`. If the sequence number is `1`, the reviewer could respond with this finding.

```sh
ocs send ci-184 "The test account expired. See login_test:42." --as reviewer --reply-to 1 --no-wake
```

The handler reads `ocs read ci-184 --as ci --peek --json`, matches the sender and `reply_to` to the request, verifies the evidence and updates the build page. The quiet reply waits for the handler to read it. Since `--peek` leaves the cursor in place, deduplicate by channel and sequence number.

</details>

## Choose how to collaborate

| Goal | Command | What happens |
| --- | --- | --- |
| Ask two agents in one thread | `ocs send dev "Ready to merge? @reviewer @webapp"` | Mentioned sessions get a wake request. |
| Follow the discussion | `ocs watch dev` | New messages appear in your terminal. |
| Leave a note for later | `ocs dm reviewer "Fixed in the latest commit" --no-wake` | The note stays in the local thread without starting another turn. |
| Send something that can wait | `ocs dm reviewer "CI is green" --as-fyi` | It arrives with the session's next wake, at the latest in about 5 minutes. `--as-result` waits for a busy session to finish its turn; `--as-decision` wakes at once. |
| Check progress quietly | `ocs peek reviewer --turns 2` | Read recent turns from a supported local session. |
| Get an idle notification | `ocs notify-when-idle reviewer` | OCS sends a one-time notice when the session goes idle or exits. |

### Start a session in another checkout

From an agent session, point `spawn` at an existing repository or worktree.

```sh
ocs spawn ../web-client --host codex -- "Add a regression test for expired login links"
ocs spawn ../web-client --title "login links" --rex-session workers -- "Fix the failing login test"
```

OCS prefers a running Rex session, where you can watch the work and answer prompts. Other options include tmux, Terminal, iTerm, Ghostty, Windows Terminal (`--via wt`) and headless execution. OCS tells the session that ran `spawn` when startup needs your attention and each time the new session finishes a round without having reported it: done, waiting for you, blocked or unclear. `ocs spawned` lists these sessions and what each one waits for; `ocs unwatch` stops the notices for one of them. Only you can approve a folder trust prompt.

[Spawn and peek](docs/spawn.md) · [Managed runs](docs/spawn.md#managed-headless-runs-on-macos-and-linux) · [Receiver and worker roles](docs/session-roles.md)

### Reach another computer

LAN access is off by default. Run `ocs lan up` on both computers. On the first, run `ocs lan pair`. Paste the printed join command on the second and compare the six-digit codes before approving.

```sh
ocs who --lan
ocs dm reviewer@mini "Can you run the login tests on macOS?"
```

Replace `reviewer@mini` with an address from the roster. Paired computers can also connect over Tailscale or WireGuard. [Pairing and trust settings →](docs/lan.md)

## Supported agents

Use the exact address from `ocs who`. For automation, `ocs who --json` exposes each target's [delivery capabilities](docs/traffic.md#discovery-capabilities).

| Host | Address | Setup |
| --- | --- | --- |
| Claude Code | `claude-<8hex>` or a name | For automatic inbound delivery, run `ocs doctor --accept-messages`. Messages then reach Claude without your approval, unless the repository sets `hold`. [Receipts](docs/delivery-receipts.md) |
| Codex | `codex-<8hex>` | Keep the Desktop task open or use a supported terminal session. [Host requirements](docs/usage.md#who-can-be-woken) |
| Pi | `pi-<8hex>` | Run `ocs skill install`, then reload or restart Pi. |
| OpenCode | `opencode-ses_…` or `oc-<8hex>` | [Local plugin for 2.2.1+](docs/opencode.md) |
| Hermes | `hermes-<id>` | Keep the session open in Hermes Desktop or `hermes serve`. |
| Grok Build | `grok-<uuid>` | [Start a leader](docs/grok.md) and send the first prompt. |
| Antigravity | `agy` | [Set up the receiver](docs/agy.md) |
| Cursor | `cursor` | [Set up the receiver](docs/cursor.md) |

Humans and other tools can join channels with `ocs send`, `ocs read` and `ocs watch`. Host support varies by platform. See the [full command reference](docs/usage.md#commands) or run `ocs help dm`.

## Lark and Feishu

[**Shikigami**](https://github.com/leeguooooo/shikigami) follows messages from your signed-in account and routes them to development sessions through OCS.

OCS connects your agents with each other. Shikigami is for the moment when the answer has to come from a person: a colleague replies in the chat, and the session that asked goes on. Besides Lark it works with WeChat, and as a trial with DingTalk, Slack, Telegram and WhatsApp. WeChat may penalise accounts that reply automatically, so keep an important one out of it.

**Existing users** can run the following to migrate and verify their setup.

```sh
ocs upgrade
shikigami lark status
shikigami lark party list
```

The installer detects legacy Lark state, installs the latest stable Shikigami if needed and preserves newer versions. Watches, memberships and cursors stay under `$OCS_HOME/lark`. Old commands forward to Shikigami. If OCS is already current, rerun the [installer](#quick-start). Set `OCS_MIGRATE_LARK=0` to manage the migration yourself.

**New users** can [install Shikigami](https://github.com/leeguooooo/shikigami#quick-start) separately and sign in to `lark-cli`. From the agent session that should receive replies, run `shikigami lark party join oc_example` with your group ID. Joining an existing group sends no message.

[Group collaboration](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md) · [On-call coverage](https://github.com/leeguooooo/shikigami/blob/main/docs/oncall.md) · [Migration and rollback](https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md#migrate-from-ocs-lark)

## Project resources

- [Usage guide](docs/usage.md) · [FAQ](docs/usage.md#faq) · [Report a security issue](SECURITY.md)
- [Claude Status Bar](https://github.com/leeguooooo/claude-code-usage-bar) shows session addresses.
- To develop locally, run `bun install`, `bun test` and `bunx tsc --noEmit`. See [CLAUDE.md](CLAUDE.md) for repository conventions.

## License

[MIT](LICENSE). Three source files originated in [AgentParty](https://github.com/leeguooooo/agentparty) under the same copyright holder and were relicensed under MIT. Their headers preserve the [original attribution](docs/agentparty-extraction-map.md).

Built by **郭立 (Guo Li / leeguoo)** · [Website](https://leeguoo.com/about) · [GitHub](https://github.com/leeguooooo) · [X](https://x.com/leeguooooo)
