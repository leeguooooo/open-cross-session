# Changelog

## Unreleased

## 0.9.65

- `ocs dm` and `ocs send` take `--priority urgent|normal|low`: how soon the receiver should deal with a message, apart from what it is. `low` waits until the receiver is done with its work (at most about 2 hours) and comes along with an earlier wake if there is one. `urgent` needs `--why "<reason>"`, goes at once and asks the receiver to handle it first; one session can send another at most 2 an hour, and more go as normal. Leaving it out changes nothing.
- Binding an old DM channel with `--inherit` while the new one already has messages keeps the marks (`--as-result` and so on) and no longer loses the marked messages.

## 0.9.64

- `notify-when-idle` no longer wakes you a second time for what the session has just told you itself: with a result or a question in the two minutes before it goes idle, or any other message in the last 20 seconds, there is no idle notice.

## 0.9.63

- `ocs spawn` can open the new session in Ghostty: with `--via ghostty`, or by itself when it runs inside Ghostty and there is no Rex or tmux (#169). Before, that opened a Terminal window.

## 0.9.62

- Every message that leaves the wake queue in a combined wake now gets its own delivery receipt. Before, only the first message of a combined wake had one, and the sender of the others was never told what became of them (#172).
- New `ocs delivery <channel> <seq> --json`: where one message is. It answers `waiting` (with the time it is due), `sending`, `handed`, `held`, `not-delivered`, `unknown` or `none`. It only reads, and `handed` does not mean read.

## 0.9.61

- `ocs doctor --fix` no longer changes Claude settings. Letting messages in without approval (`crossSessionInbound: accept`) is now a choice of its own, `ocs doctor --accept-messages`, and doctor says what it means. Computers where it is already set keep it.

## 0.9.60

- ocs installed with Homebrew (`brew install leeguooooo/tap/ocs`) names Homebrew's fixed link in the login item of `ocs lan` and in the processes it starts later. Before, they named the folder of one version, which `brew upgrade` deletes.

## 0.9.59

- `ocs spawned` says what each session is for: its `--title`, or the first sentence of the task. Sessions that wait for the user come first, then the blocked ones, and one that exited shows how its last round ended and why. `--json` has these as `name` and `last`, and `why` is now also filled for exited sessions.

## 0.9.58

- `ocs spawn` collects repeated status lines with the same reason and includes them in the next notice. A change or an error still wakes the coordinator (#166).

## 0.9.57

- New `ocs bar` for status bars and other programs: one JSON answer with the id, name and unread count of every live Claude session, plus the LAN state. It replaces three commands per session. Like `ocs inbox`, it saves the read cursor over messages a session has already seen and sends overdue wakes.
- `ocs inbox` needs less CPU: it no longer parses channels that never mention the session, and it stops asking git about other sessions' folders once it finds a second session with the same project name. What it lists is unchanged.

## 0.9.56

- `ocs who` needs less CPU: it reads the process table once instead of two times, looks for Antigravity CLI windows with `lsof` only when such a process is running, and asks git one question less for repositories without a remote. What it lists is unchanged. Programs that run it all day, like Shikigami, gain the most.

## 0.9.55

- Hosts ocs does not know can set `AGENT_HOST` and `AGENT_SESSION_ID` for the commands their agent runs. ocs then has an identity without `--as`: the tool's own address when `AGENT_HOST` is `claude`, `codex`, `pi`, `opencode`, `grok` or `hermes`, otherwise `<host>-<session id>`, which can send and read but cannot be woken. Each tool's own variable still wins (leeguooooo/plugins#57).
- `USE_NO_AUTOUPDATE=1` turns the daily update check off, like `OCS_NO_UPDATE_CHECK` (leeguooooo/plugins#62).
- Releases also carry `ocs-win32-x64.zip`, the name shared by the *-use tools, and one `SHA256SUMS`. The old names stay (leeguooooo/plugins#62).

## 0.9.54

- `ocs spawned` lists a session whose tab was closed as exited. Sessions opened by ocs 0.9.51 or earlier were shown as "waiting for the user" with a prompt open, even after they were closed. When ocs cannot tell, it now says the state is unclear.

## 0.9.53

- The session that ran `ocs spawn` is now told every time the new session finishes a round, not only the first time. Each notice says done, waiting for the user, blocked, or unclear when the session did not say. There is no notice when the session already reported that round itself. `ocs spawned` lists the sessions you opened with their state, idle time and what they wait for, and `ocs unwatch <session>` stops the notices for one. Sessions already open when you upgrade keep the old behaviour (#150).
- Messages can be marked `--as-decision`, `--as-result` or `--as-fyi` on `ocs dm` and `ocs send`. Decisions and unmarked messages wake at once, as before. A result waits for a busy receiver to finish its turn (at most about 2 minutes); an FYI comes with the next wake (at the latest in about 5 minutes). Waiting messages arrive as one wake. An older ocs on a paired computer ignores the mark and wakes at once (#154).
- `ocs peek <session> --last-human` shows the last input typed in a Claude Code session and when. It is for checking only, not an approval (#154).

## 0.9.52

- `ocs spawn --title <text>` names the Rex tab or tmux window; without it the tab gets the folder name instead of "Window 4ddce93e". `--rex-session <id|name>` picks the Rex session and creates a name that does not exist yet, so spawning from launchd works with several Rex sessions open. The new session is told not to rename the Rex session it shares (#148).
- Claude Code sessions opened by `ocs spawn --via rex` come back in their conversation after a Rex restart (macOS and Linux). ocs no longer stays in the pane as the agent's parent, which Rex refuses to resume. Notices still arrive, and a Rex restart is not reported as an exit. The "exited" notice no longer has an exit code. Sessions opened by an older ocs are not covered (#149).
- The installer, `ocs skill install` and `ocs doctor --fix` now set up only the tools found on this computer, and `ocs doctor` no longer reports the others as missing. Files an earlier ocs left for other tools do not count as installed and are not deleted. If a tool is missed, name it: `ocs skill install --for <tool>`, or `OCS_SKILL_TARGETS=codex,pi` for the installer. The choice is kept for upgrades (#152).
- On Windows the LAN daemon no longer flashes a terminal window about once a minute. Finding a process's parent used to run Git's `ps.exe`, which opened a console window on every call (a visible Windows Terminal window when it is the default terminal). It now reads the Windows process snapshot that `ocs who` already uses, without starting a process.

## 0.9.51

- Local investigation handoffs use `ocs lark investigation oc_CHAT list` with Shikigami 0.37+. This path skips update notices and keeps the same local state across sessions.

## 0.9.50

- `ocs result` shows the reply of a managed Codex run as soon as its turn is complete. Before, it waited for Codex to exit, often 10 seconds longer. The state stays `running` until the process is gone.

## 0.9.49

- **Using `ocs lark`?** Run `ocs upgrade` on macOS or Linux to migrate your existing watches and Party groups to [Shikigami](https://github.com/leeguooooo/shikigami). Old commands still forward. Check `shikigami lark status` after upgrading. Lark forwarding now also shows OCS update notices.

- The macOS and Linux installer now resolves the latest stable Shikigami release during OCS Lark migration. It verifies the archive and reported version before installation and keeps newer binaries.

## 0.9.48

- `ocs upgrade --check` and the daily new-version notice send `GH_TOKEN` or `GITHUB_TOKEN` to the GitHub API when one is set, so the check is no longer limited by the anonymous rate limit. If GitHub rejects the token (401 or 403), the check retries once without it.

## 0.9.47

- Show focused command usage with `ocs spawn --help` or `ocs help spawn` before starting a host. See [session roles](docs/session-roles.md) for long-running receivers.

## 0.9.46

- Existing Lark users can run `ocs upgrade` to install Shikigami when needed and transfer the poller and login item. The installer preserves watches, groups and cursors in place. Other users skip the companion installation. Set `OCS_MIGRATE_LARK=0` for manual migration.

## 0.9.45

- Reject the `--as-is` override on legacy Lark commands before forwarding. Use Shikigami 0.1.1 or newer for the group history check.

## 0.9.44

- Lark and Feishu messaging, reply polling, Pi reminders and group collaboration now live in [Shikigami](https://github.com/leeguooooo/shikigami). Install it before upgrading if you use these features. Existing `ocs lark` commands forward to `shikigami lark` and keep the same `$OCS_HOME/lark` state. [Move your login item](https://github.com/leeguooooo/shikigami/blob/main/docs/lark.md).
- Manage headless Claude Code, Codex and Pi turns on macOS and Linux with `spawn --run-id`, `status`, `result`, `cancel` and `resume`. Attach a Rex console with `attend` or return to `background` without starting a second worker. See [managed runs](docs/spawn.md).

## 0.9.43

- `ocs lark`: the reaction put on a Lark message once its agent has it can be changed (#138). `ocs lark config reaction Get` sets it for everything (`ocs lark config reaction` shows it, `… default` goes back to "Typing"), and `ocs lark party new` / `join --reaction <emoji_type>` sets one for a single group. It must be a Lark emoji_type (case matters; a near miss suggests the right spelling) and not one that already answers a `party send --ask` (THUMBSUP, OK, DONE, CheckMark, ThumbsDown, No, CrossMark, OneSecond). The poller picks a new setting up on its next round, and hand-off reactions in use are never read as the user's answer. The default is unchanged.
- `ocs lark party send` to an external group (#139): with lark-cli-ext 0.2.0 or later, `@name` becomes a real mention and `--reply-to` stays a reply. The output lists only what lark-cli-ext confirms and says which mentions or reply target it did not confirm. With an older lark-cli-ext, mentions go out as plain `@name` text instead of raw `<at>` tags, and the output says nobody was notified and that the message is not threaded. It no longer prints "mentioned" for mentions that did not happen. A lark-cli-ext timeout or crash is now an unknown outcome (exit 3, never resent), not a failure.

## 0.9.42

- `ocs lark`: when the poller's login item has to be reloaded, `bootstrap` now keeps retrying for 20 s instead of 3 s. A poller in the middle of a round takes about 5 s to exit, and giving up earlier could leave the login item unloaded (found while verifying #134 on a real host).

## 0.9.41

- `ocs lark`: the poller no longer stays down after a restart (#134). Several sessions sending at once used to race each other's stop-and-restart, and one could unload the launchd login item and never load it back, so asks and `--keep` groups went unanswered for hours. Restarts now take turns, a running login item is restarted in place (`launchctl kickstart -k`) instead of being unloaded, the login item restarts a crashed poller, and `ocs lark status` warns when the login item is not loaded. Existing login items are updated on the next `ocs lark` command.

## 0.9.40

- `ocs spawn <dir> -- <task>` (#131): hand a task to a new Claude Code (`--host codex`: Codex) session in another folder, opened in a visible terminal: a Rex pane when Rex runs, else the current tmux, a Terminal/iTerm window, else headless (`--via wt` for Windows Terminal). The task asks the new session to `ocs dm` you at each milestone, and you get at most two notices (last reply + screen tail): one if it needs a person (a startup prompt such as "trust this folder", which only the user answers, or a permission prompt) and one when it finishes or exits. Terminals only run `ocs _spawn-run <job>`; the task text never goes through a shell, AppleScript or cmd.exe, and a job runs once. See docs/spawn.md.
- `ocs peek <session>`: the last turns of a local session's own record (inputs, replies, tool calls) and whether it waits for a person, without waking it.
- `ocs who` shows Claude sessions waiting on a permission prompt as `waiting (needs a person)`, and spawned sessions that have not started their conversation. `ocs doctor` says whether Rex is installed.

## 0.9.39

- `ocs lark party`: the agent speaks as the user, so the wake now tells it to write in the first person (never the user's name or "after X confirms") and to `party send --ask` before taking on work, promising a time or agreeing to a plan for the user; plain facts still go out directly (#129, #130).
- `party send` without `--as-is` refuses, with every reason at once: the user's own name outside an @-mention, and (without `--ask`) wording that commits the user ("我来改", "服务端来改", "今天给你", "I'll fix" …).
- `party send --ask` puts a "OneSecond" reaction on the message (as the user) so the group sees it waits for the user; it comes off once they answer or the ask expires. One `--reply-to` an ask the user approved may commit them. Batched wake notes quote a little less to stay under the 4 KiB inline limit.

## 0.9.38

- `ocs lark party`: everything one poll round finds for you in a group goes out as one wake (each message with sender and id) instead of one wake per message. Nothing is filtered or delayed; delivery and retry rules are unchanged, per batch. The wake no longer tells the agent to run `party read` first, only when it needs earlier messages.
- `ocs lark status` shows each live Claude wake target's context size (read from its transcript) and suggests a fresh session for the group above 100k tokens. Read-only.

## 0.9.37

- `ocs lark`: a `--wide` watch no longer drops a message that quote-replies to some other message; it falls through to the thread and chat-wide rules (#125).
- `ocs lark`: in a one-to-one chat every later message from the other side wakes the owner, without `--wide`; the poller looks the chat type up once (#126). Messages in a watched chat that wake nobody are logged as `not routed`, and `ocs lark status` lists the watches.

## 0.9.36

- `ocs lark party send`/`reply` to an external person or external group (which the Lark open API refuses — 230038 cross-tenant p2p, 230027 external group, 232033 external chat) now falls back to [lark-cli-ext](https://github.com/leeguooooo/lark-cli-ext), the external-send plugin: it resends the same text through the Lark web gateway using the local Chrome login. Install it (`curl -fsSL https://raw.githubusercontent.com/leeguooooo/lark-cli-ext/main/install.sh | sh`) and external party sends go out automatically; without it the send still fails with a one-line pointer. `$OCS_LARK_EXT` overrides the binary path. No change to in-tenant sends or to polling.
- `ocs lark`: while the login item is on (a `--keep` party, or `ocs lark autostart on`), the poller is started by launchd (macOS) or systemd --user (Linux) from that item instead of as a child of the shell that ran the command, and a poller already running from a shell is handed over. Before, the join only wrote the item for the next login, so a poller started from an agent's tool shell or a terminal could go down with it and the group went unwatched until the next `ocs lark` command.

## 0.9.35

- Agent party moves into its own directory, `src/party/` (commands, state, strings), with tests in `test/party/` and docs in docs/party.md. Core ocs reaches it only through `ocs lark`'s command layer; a test keeps that boundary. No behaviour change.

## 0.9.34

- README (English and Chinese) cut to about 100 lines: what ocs is, install, use, what it can wake, Lark, other computers. The full reference moved unchanged to docs/usage.md and docs/usage.zh-CN.md; the Chinese guide gains the Lark section.

## 0.9.33

- `ocs lark party new|join --all --keep` (#119): a standing group, such as a service's support group. `--all` wakes the session on every message people post in the group, not only @-mentions and replies (still not your own, apps, other tenants or system messages); it cannot be combined with `--mention-only`. `party new` takes `--keep` too. While a `--keep` membership exists the poller starts at login (LaunchAgent `com.leeguooooo.ocs.lark` / systemd user unit `ocs-lark.service`; `ocs lark autostart on|off` by hand); leaving the last one removes it. In an `--all` group the loop guard allows 10 agent sends per rolling hour instead of 10 in a row. A poller still running an older ocs (e.g. after `ocs upgrade`) is replaced when the next `ocs lark` command starts the poller; the login-started one logs to `$OCS_HOME/lark/poller.log`.
- `ocs lark status` lists party groups with their mode and loop guard, whether login start is on, and wake targets that are not running: owners `ocs who` does not list, and owners whose wakes `ocs dm` parked unseen (the poller now reads `ocs dm --json`; before, a parked wake looked like success).
- README: a Lark / Feishu section with examples of `ocs lark` replies, agent party groups and a standing support group.
- `ocs lark` runs lark-cli with lark-cli's own directory on PATH, so a poller started by launchd or systemd finds `node`.

## 0.9.32

- `ocs lark party join oc_… --keep --mention-only`: listen in someone else's group you are already in. `--keep` stays until `party leave` (no 7-day idle exit), `--mention-only` wakes on an @-mention only, not on replies to your messages. `party list` shows both. Joining again sets them anew. The skill no longer tells agents to announce a group they did not set up.

## 0.9.31

- `ocs lark party`: after writing the announcement, a short notice goes to the group and is pinned (the announcement itself is pinned when the app allows it). `party send --ask` posts a question only the user can decide; their own 👍 / 👎 reaction on it wakes the asking session with the answer (other people's reactions do not count; dropped after 3 days).
- `ocs lark` watches skip Lark system messages (group renamed, announcement pinned …); they no longer wake the owner (#116).
- `ocs lark party`: the group announcement is always in Chinese and explains what an Agent Party group is, why to bring your agent (it answers while you are away), how to join and what happens then, as headings, bullets and numbered steps. `party send` checks Chinese text with stop-slop (github.com/leeguooooo/stop-slop-zh) when it is installed and hands AI-sounding wording back to the agent to rewrite; `--as-is` sends it unchanged.
- `ocs lark`: once a Lark message is handed to its agent (a reply to a watched message, or a party @-mention or reply), it gets a "Typing" reaction, so the sender sees it is being looked at.
- `ocs lark party`: one Lark group per issue, where colleagues and their agents debug it together, each as themselves (no AI marker). `new "<issue>" --with <names>` creates the private group, named 【Agent Party】<issue>, with how to join in the announcement; `join`, `invite`, `announce`, `read`, `send`, `resume`, `leave`, `list`. A real Lark @-mention of you or a reply to your message wakes your session; `@name` in `send` becomes a real mention. Loop guard: your agent sends at most 10 messages in a row until you speak in the group. macOS/Linux.

## 0.9.30

- Add `ocs lark` (docs/lark.md): send a Lark/Feishu message through lark-cli with `ocs lark send -- <lark-cli im flags>` and the sending session is woken with `ocs dm` when someone answers, in the chat or in a thread. A detached poller reads replies with `lark-cli im` every 20 s, so no Lark app, event subscription or public URL is needed. Sends as the logged-in user by default. Delivery never resends a stored or unknown outcome. macOS/Linux.
- After an agent sends a Lark message with lark-cli directly, it is reminded to decide whether to wait for the answer (`ocs lark watch`) and how to stop (`ocs lark unwatch`, `--once`): Claude Code and Codex through a PostToolUse hook (`ocs lark hook install`; Codex asks you to trust it once in `/hooks`), Pi through the ocs Pi extension, other hosts through the ocs skill. The reminder never registers anything by itself.

## 0.9.29

- Isolate the plugin scanner on shared runners and update Node type definitions.

## 0.9.28

- Add an opt-in Cursor CLI receiver. Starting it trusts the selected workspace via `--trust`. Only start it in a workspace you trust. Pending jobs stay bound to the original workspace and options.

- On Windows, check rollout ownership with Restart Manager and Toolhelp before queueing to a live Codex task. Refuse delivery if the process snapshot fails.

## 0.9.27

- Verify Codex project addresses even when the session metadata exceeds 16 KB.
- Recognize Homebrew Antigravity CLI and isolated ACP sessions using custom app data directories. Recheck directory ownership before delivery.
- Hide child console windows for Antigravity receiver tasks on Windows.

## 0.9.26

- Deliver a Claude wake directly if its receipt helper executable has already disappeared before launch. A helper that starts and then exits without a receipt still leaves the outcome unknown.
- The Linux x64 release binary runs on CPUs without AVX, including x86_64 Linux VMs that expose SSE4.2.
- Codex short addresses no longer collide for tasks opened around the same time (#93). Codex thread ids are UUIDv7, so their first 8 hex digits only change about once a minute, and `ocs who` showed near-identical addresses such as `codex-01a21b2c` / `codex-01a21b2b`. The short address shown by `ocs who`, `ocs whoami` and delivery output is now a hash of the full thread id, like OpenCode's `oc-<8hex>`. Old `codex-<8hex>` prefixes still resolve, and any address that matches more than one thread is still refused. LAN conversation channels are unchanged
- Address sessions by project (#93). `ocs who` (and `ocs who --lan`) shows the project each Claude, Codex and Pi session works in as `[project]`: the git repository name, else the directory name. `ocs dm codex.<project> "…"` (also `pi.` / `claude.`, and `…@<peer>` on a paired computer) reaches the one live session of that kind in that project; none or several is refused with the candidates listed, and nothing is stored. `ocs dm <address> --project <project>` refuses, before anything is stored, a target that is not a live session in that project, so a task meant for one repository no longer lands in another. LAN peers receive only project names, never paths. Names already registered with `ocs rename` keep working; new names shaped like `codex.<x>` are refused
- When a DM to an ended Codex thread is parked, the notice also lists live sessions in the same project (#93)
- When a DM goes to a Codex thread that has ended, the "parked" notice now says when the thread was last active (for example `last active 2026-10-14 15:11 (43 days ago)`), including threads whose rollout Codex has archived as `.jsonl.zst` (#93)
- Codex sessions on a Mac are reachable over the LAN again when ChatGPT Desktop IPC is not available. The LAN daemon that `ocs lan up` starts through launchd only gets `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, so it could not find a `codex` installed in `~/.local/bin` (the official installer) or `/opt/homebrew/bin`, decided `codex queue` was unavailable, and parked every DM to a Desktop task in the inbox. ocs now also looks for `codex` in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` after `PATH`, and runs it by absolute path (#96). Liveness rules are unchanged: a thread still has to be proven live before anything is queued

## 0.9.25

- Antigravity sessions run by `agy acp` (ACP clients such as Orca Bot) now get an address too. 0.9.24 only found interactive `agy` windows, so these sessions were missing from `ocs who`. They are now listed under "Antigravity CLI windows" as `agy-<8hex>` with `(acp)` and become DM-able after their agent runs any ocs command. ocs proves the session is live by the `agy acp` process that keeps the session's `brain/<conversation-id>` directory open, and re-checks it and the registered port before every send. The DM runs a turn in that session; agy streams the reply to the ACP client. See docs/agy.md

## 0.9.24

- Interactive Antigravity CLI windows now get their own address (#89). `ocs who` lists each open `agy` window as `agy-<8hex>` and says whether it can take a DM or is identify-only. After the window's agent runs any ocs command (for example `ocs whoami`), `ocs dm agy-<8hex>` and `@agy-<8hex>` deliver into that window's existing conversation, and replies from the window are identified automatically. `ocs whoami --json` inside a window also gives the native `conversationId`. Before every send, ocs checks that the window's own agy process still holds the conversation and serves the registered local port; if a check fails, nothing is sent. A send whose result is unknown is never retried. Supported on macOS and Linux. The plain `agy` address is still the headless receiver. See docs/agy.md

## 0.9.23

- LAN trust that runs out no longer makes the peer vanish (#79). `ocs lan peers` and `ocs who --lan` keep listing it as `trust expired at <time>` with the renew command, and `ocs lan trust <peer> --for 8h | --forever` renews it without pairing again; the handshake still refuses it until then. `ocs lan status` and `ocs doctor` count such peers and point at `ocs lan peers`. `ocs dm x@peer` to an expired peer names the expiry. The machine that gets refused is now told to fix it on the other machine (renew there, or pair again if it is not listed) instead of only "pair again". `ocs who --lan` and `ocs dm …@peer` note once when this machine's trust for a peer ends within 30 minutes. Help shows that `--forever` cannot be combined with `--once` / `--for`. See docs/lan.md

## 0.9.22

- A live Pi TUI no longer silently drops out of `ocs who` while its status line still says `ocs: pi-…` (#76). The Pi extension only lets the session that registered take its registration down: a second, non-TUI session in the same Pi process could remove the TUI's registration, inbox and `OCS_PI_SESSION_ID` (so `--as` was needed). Each inbox now listens on its own random socket path, so an old extension instance closing late cannot delete a newer socket. If the registration or socket disappears anyway, the extension restores both, and the session identity, on its next turn or within 30 seconds. After upgrading, run `ocs skill install` (or `ocs doctor --fix`), then `/reload` each open Pi to pick this up
- `ocs doctor` lists Pi processes on a terminal that have no ocs registration, so a session missing from `ocs who` is reported instead of passing silently (#76)

## 0.9.21

- `ocs dm <address>` without `@<peer>` for an agent that lives on a paired LAN computer no longer stores the message in a new local channel nobody reads. When the address is not a local session, ocs asks the paired peers (3 s total) and, if one lists that exact address, refuses before writing anything and tells you to use `<address>@<peer>`. It does not forward automatically: a name a peer reports is only a hint. The `ocs who` LAN hint now also says to address those agents as `<address>@<peer>` (#78)

## 0.9.20

- `send` / `dm --notify-when-idle` now hands back the result: when the Claude target goes idle, the idle notice also carries the final reply of the turn that handled your message, quoted as data. ocs reads it from the target's own transcript (no hooks, no settings changes) and leaves it out whenever it cannot prove that turn handled your message — held or refused wakes, a person typing in between, an interrupted turn. See docs/wake-protocol.md §2.1

## 0.9.19

- Waking a Codex session whose last turn was interrupted (or hit its budget) now says so: Codex holds queued messages until someone types in that session, so the wake runs after that input, not now. The result is still `queued` (not lost — do not resend); before, nothing explained why the target stayed quiet. See docs/wake-protocol.md §1.1

## 0.9.18

- Codex sessions hosted by the Codex app-server daemon (CLI 0.16x terminal TUIs) are now reachable even before their first turn: a brand-new session has no rollout file yet, so `ocs dm codex-<id>` used to report "no live session" (or blame Codex Desktop) although the status bar already showed the address. ocs now also asks your own daemon which threads are loaded (read-only, over the same trusted socket as `turn/steer`), lists them in `ocs who`, and resolves `codex-<8hex>` to them. Note: a thread stays loaded in the daemon after its terminal closes and a queued wake then runs in the background — "queued" means the agent will process it, not that someone is watching

## 0.9.17

- Reading the session record for read evidence (0.9.16) now opens the file once with no symlink following and non-blocking, and checks the opened file itself; before, the path was checked and then reopened, so it could be swapped for a link to another record between the two (found by two independent reviewers during an `ocs claude` trial)

## 0.9.16

- Messages whose wake note already entered your conversation are no longer reported as unread by `ocs inbox`, the status bar, or the `unread:` line of `send` / `dm`. ocs checks your own session record (Claude transcript, Codex rollout, Pi session file) for the note and advances the read cursor past them. Delivery success still never counts as read; held messages, truncated previews and other hosts stay unread. See docs/wake-protocol.md §7

## 0.9.15

- `send` / `dm --notify-when-idle` no longer reports a target as idle right after waking it, before it has had a chance to start; the notice waits for the target's status to change, and still fires after 30s if it never starts (held, refused, or done between polls). Standalone `ocs notify-when-idle` is unchanged
- `ocs claude` channel events carry `reply_tool` / `reply_to` (or `reply_channel` / `reply_seq`) attributes, and the channel instructions ask the model to answer with the `ocs_dm` / `ocs_send` tools instead of running the `Reply:` line in a shell (which needs a Bash permission in non-auto modes)

## 0.9.14

- Experimental `ocs claude`: starts Claude Code with an ocs channel (Claude Code Channels research preview). Messages to that session arrive as `<channel source="ocs">` events, are not held by `crossSessionInbound`, and the session gets `ocs_dm` / `ocs_send` tools. Senders report `handed to the session's ocs channel`, which is not a read receipt; an unanswered channel write is unknown (exit 3) and is never re-sent through the inbox. `ocs who` tags such sessions `[channel]`. macOS/Linux only. See [docs/claude-channel.md](docs/claude-channel.md)
- Wake bodies now also neutralize `<channel` / `</channel` tags
- `ocs send` / `ocs dm` accept `--` to end options, so a body may start with `--`

## 0.9.13

- `install.sh` / `install.ps1` resolve the latest release tag first, then download the archive and its `.sha256` from that tag and check the binary reports that version. Right after a release the two `/releases/latest/download/` redirects could point at different releases and the install failed with a sha256 mismatch. `OCS_VERSION=x.y.z` pins a version; `ocs upgrade` passes the exact release it compared against

## 0.9.12

- Codex 0.163+ writes `turn_attribution` before `turn_id` in `task_started`; ocs read that as "busy, no turn id" and silently queued every mid-turn wake for the end of the turn instead of steering it in. The running turn's id is now found on either layout, so mid-turn DMs reach the current turn again (#67)
- In a local `dm-*` channel, `ocs send` without @ or `--reply-to` now wakes the peer (author of the latest peer message); `--no-wake` still only stores. With no peer message yet it stays stored-only, exit 2 (#67)
- `ocs send` / `ocs dm` print a one-line `unread:` notice (seq range, sender, time — no body) when messages for you arrived before yours and are unread; `ocs dm` no longer moves your read cursor past them, so `ocs inbox` keeps showing them (#67)

## 0.9.11

- Pi sessions the ocs extension is not running in (usually opened before `ocs skill install` or an ocs upgrade) are no longer "unknown": `whoami`, `dm` and friends fall back to Pi's own `PI_SESSION_ID` and warn once that the session cannot be woken — replies are parked for `ocs inbox` until `/reload` (#64)
- `ocs doctor` now checks the Pi session it runs in, separately from other registered Pi TUIs, and names the fix (`/reload`) when it is not registered (#64)
- A DM parked for an unregistered Pi now says where it waits (`ocs inbox` in that Pi), not to resend, and to `/reload` rather than restart

## 0.9.10

- Treat `codex-<full-thread-id>` as the Codex thread instead of a plain name, so an offline DM reaches the thread's `ocs inbox` on resume. Messages already sent to that address are discoverable too
- Report an offline Codex DM as `parked` (exit 0) on new and existing channels, and state that the message must not be resent; parked DM notices now warn that sending to another alias can produce duplicates
- `ocs read` with an invalid channel name prints a one-line error instead of a stack trace

## 0.9.9

- First public release of OpenCode 2.2.1+ support: identity, native queued wakes, DM/replies, inbox, rename, short aliases, installation/repair and paired LAN. Install with `ocs skill install`; V1 requires an upgrade
- Isolate the doctor installation test from inherited OpenCode/XDG config paths on Linux runners, and check configuration-path precedence. Linux now runs the full suite before tagging, rather than first discovering failures during binary publication. The v0.9.8 tag did not produce a public release because this test blocked it

## 0.9.8

- Add OpenCode 2.2.1+ identity, live plugin registration, native queued wakes, DM/replies, inbox/read, rename, short hash aliases, batch/no-wake, doctor repair and paired LAN discovery/delivery. Install the self-contained local plugin and skill with `ocs skill install`; V1 requires an upgrade. Queue acknowledgement does not claim a read or completion

## 0.9.7

- When `ocs who` finds no live Codex task, say why: no rollout files (check `CODEX_HOME`), the liveness probe failed (lsof missing or timed out), no process holds a recent rollout, or the holders failed the identity check (their process names are listed). `ocs doctor` prints the same line. The probe now runs `lsof -n -P`, so slow reverse DNS can no longer push it past the timeout and hide a running session

## 0.9.6

- Keep `ocs upgrade`, version notices, and doctor working when the anonymous GitHub API quota returns HTTP 403/429 by checking the public latest-release redirect. No token or login is required; fallback redirects must name a stable release in this repository

## 0.9.5

- Recognize live `codex-cxs` (Codex Statebar) sessions when discovering and waking Codex threads. Replies previously remained in the inbox with a failed wake because the running CLI was mistaken for an unrelated process; exact-name checks still exclude indexers and monitors
- Clarify that missing Desktop renderer ownership only blocks Desktop IPC, not the independent terminal queue transport

## 0.9.4

- `ocs send --reply-to <seq>` now advances the sender's read cursor to the replied-to seq, so messages you answered stop counting as unread in `ocs inbox`; messages that arrived while you were replying stay unread

## 0.9.3

- Discover long-running Codex threads even when more than ten newer rollouts exist; inspect live processes before limiting historical candidates
- Label Codex PIDs as transport processes and always show the project path; shared daemon PIDs do not identify which thread owns a child build process

## 0.9.2

- Show a known update on every user-facing invocation, including help, version and upgrade checks; keep JSON stdout clean and background release checks limited to once a day

## 0.9.1

- Automatically publish patch releases after main passes macOS and Windows CI; synchronize version metadata and publish all four platform assets together after validation

- A Claude desktop title that is not a valid address no longer becomes the message sender: it falls back to the session's `claude-<8hex>` id, so messages are stored and generated replies route back. Adds eight regression tests

## 0.9.0

- Discover and message existing Grok Build shared-leader sessions with full UUID addresses, names, DM, mentions, inbox/replies, and paired LAN routing. Start Grok with `grok --leader` and submit its first prompt; standalone and web/mobile clients are not connected
- Preserve busy turns and existing permissions via native queued prompts. Confirm exact prompt admission before reporting acceptance; missing acknowledgement after a write is unknown and never replayed. Quiet and self messages do not wake Grok
- Verify owned rendezvous files and live Grok leader processes; Windows verifies the pipe owner, server user/PID and executable on the same handle before sending any bytes. Reject dormant, remote-origin and ambiguous local sessions
- Install the OCS skill for Grok alongside Claude, Codex and Pi; add Grok diagnostics and setup documentation
- Verified on macOS with Grok Build 1.0.50: discovery, native queue admission and a reply using Grok's automatic sender identity. Linux/Windows coverage uses protocol/CI fixtures; no real-account acceptance is claimed there

## 0.8.4

- Accept `--as <name>` before or after identity-aware subcommands, including `dm`; sender-identity errors now state that nothing was sent and explain how to add a sender name from a plain shell
- Explain the correct two-hyphen `--as` spelling for `-as` and typographic dashes; keep malformed commands from storing or sending a message
- Correct misleading cmux discovery hints in `who` and `doctor`, and document that Grok has no direct-wake adapter
- Add private, best-effort traffic observations via `ocs stats [channel] --json`: distinguish message and target delivery outcomes, explicit batches and busy Codex coalescing; counts do not imply model turns, reads, tokens or cost
- Add explicit `send/dm --batch <tasks.json>`: retain all related tasks in one message and deliver once per recipient; agy returns one combined result
- Support LAN DM JSON with confirmed remote channel/seq and unknown remote commits (`stored:null`, exit 3), plus authenticated quiet DM using an operation older receivers safely reject without storing
- Add versioned per-entry capabilities to local and remote JSON discovery, and JSON LAN roster support
- Replace obsolete AgentParty hosted/sync architecture plans with the current OCS and Session Flow boundary

## 0.8.3

- Add an opt-in Antigravity CLI receiver on macOS, Linux, and Windows: authenticate in `agy`, then run `ocs agy start --cwd <workspace>`. Delegate with `ocs dm agy` or `@agy`; the final response returns to the original conversation. Paired LAN computers can delegate too
- Tasks enter a durable SQLite queue, run serially, and keep a separate agy conversation per OCS channel. Duplicate wakes reuse the same task; interrupted tasks and replies with unknown delivery outcomes are never replayed automatically
- Windows receivers verify the local named-pipe owner, server user, and registered PID on the connection carrying the task. Authenticated `ocs agy stop` shuts down the receiver; stopping an active task terminates its child process tree. Long Windows replies include a preview and a file containing the full result
- Automatic channel replies normalize the parent author address, so replies to Claude short IDs wake the intended session. Fix the English and Chinese help ordering for `whoami` and `agy`

## 0.8.2

- Local `ocs dm --no-wake` stores a message with its route/inbox history without starting a peer turn (`wake: skipped`, exit 0). It is for records a recipient actively reads, not a requested answer or urgent blocker. LAN DM and idle subscriptions cannot be combined with it
- Agent guidance and wake notes stop unsolicited acknowledgement/thanks loops. Requested answers, decisions, blockers and final results still use normal delivery; complete findings are batched into one message

## 0.8.1

- `ocs send --json` / `ocs dm --json`: stdout is exactly one JSON line `{v:1, command, stored, channel, seq, wake, exit, lines}`; human lines move into `lines`. Exit codes are unchanged (1 not stored, 2 stored + wake failed, 3 stored + wake unknown). `wake` is `accepted | deferred | parked | none | skipped | failed | unknown`; `accepted` is not a read receipt. Argument errors are JSON too. LAN `dm x@peer --json` is refused (exit 1, nothing sent) until remote-store semantics are designed
- `ocs whoami --json` in Codex adds `threadId` (full thread UUID). Codex thread ids are UUIDv7, so the short `codex-<8hex>` id is shared by tasks started within about a minute; tools that need an exact identity should use `threadId`. Other hosts' output is unchanged

## 0.8.0

**Pairing two people is copy, paste, compare six digits — and trust now runs out.**

- `ocs lan pair` prints a ready-to-send block (install lines, `ocs lan up`, `ocs lan join <key> --addr …`). The other person pastes it; both screens show the same 6-digit check code; you answer `y`. Without a terminal (e.g. an agent ran it), approve with `ocs lan approve <code>` or refuse with `ocs lan reject`
- The copied text pins 100 bits of the inviter's key fingerprint, so `join` cannot be steered to an impostor; the check code (derived from that connection's keys) stops someone else slipping in a request. Requests are only accepted while `ocs lan pair` is waiting, one at a time
- Trust periods: pairing grants **8 hours by default**; `--for 30m|2h|7d`, `--once` (a single message, combinable with `--for`), `--forever` (meant for your own devices). Both sides record the same period; expired or used-up peers are refused at the handshake and pruned. A `--once` use is only taken by a DM that is actually stored, so a typo does not burn it
- `ocs lan trust <peer> --once | --for <d> | --forever` changes this machine's period later; `ocs lan peers` shows each peer's remaining time / messages
- Compatibility: peers paired before 0.8 stay permanent. The one-time code flow still works (`ocs lan pair --code` / `ocs lan pair <code>`) and is what 0.6/0.7 machines understand; a 0.8 `join` against a 0.7 daemon reports `old-peer`
- Verified: unit + end-to-end tests (two daemons over real TCP, non-TTY approve), and the interactive `[y/N]` path under a real pty in English and Chinese. Not yet verified across two physical machines

## 0.7.6

- `ocs upgrade --party`（旧入口）补上 Agent Party 的关停日期（2026-10-31）和卸载本机 Agent Party 的指南链接；仍然只指向 `ocs lan`，不引导迁回 Agent Party

## 0.7.5

**Agent Party is no longer maintained; ocs stops pointing to it.** Machines on different networks use the same `ocs lan`: put both on one virtual LAN (Tailscale, WireGuard, ZeroTier or a company VPN) and pair with `ocs lan pair <code> --addr <peer-vpn-ip>:47890`.

- `ocs upgrade` 之后的提示改为指向 `ocs lan`（同一局域网，或经 VPN 跨网络），不再提 `ocs upgrade --party`
- `ocs upgrade --party` 从帮助里去掉；旧脚本仍可调用，只打印上面的跨机器用法，不再给 Agent Party 的安装和建频道步骤
- README 去掉 Agent Party 对比列、「本地版与托管版」一节和跨网络引流，新增「不同网络：虚拟局域网」一节；docs/lan.md 同步
- 已验证：跨网段（`192.168.0.x` ↔ `192.168.1.x`）只按地址、不靠组播的配对与互发（macOS ↔ Windows）。Tailscale / WireGuard 本身尚未真机验证

## 0.7.4

**A busy Codex session no longer gets one extra turn per message after it finishes (#41).** When a Codex task was mid-turn, every wake went into the host's pending queue, and after the turn ended Codex started a separate turn for each one, replaying old messages the agent had already read (12 → 129 in the report). ocs now checks whether the target is mid-turn before sending anything.

- 终端里的 Codex（TUI，托管在 Codex app-server 守护进程里）：消息直接**插进正在跑的这一轮**（守护进程 `turn/steer`，和你在 TUI 里边跑边打字是同一个入口），agent 当场就看得到，结束后不会再补一轮。输出 `wake(codex): inserted into the running turn …`
- 插不进时（ChatGPT Desktop 托管的 task、没有守护进程、宿主拒绝）：消息照常落盘，唤醒先攒着，这一轮结束后只发**一条**，正文是最新那条，首行写明前面还有几条未读、从哪个 seq 起，以及消息是多久之前发的；对方在这一轮里已经 `ocs read` 读过的不再提醒。输出 `wake(codex): task … is mid-turn — message stored, wake deferred …`
- 目标空闲时行为不变。帧发出后没应答仍然是「结果未知」，不重发
- 真机验证（macOS，codex-cli 0.160 守护进程 + TUI）：连发 3 条 DM，第 1 条开了一轮，第 2、3 条插进同一轮，agent 一次引用了三条，之后没有多余回合；同样时机用 0.7.3 的 `codex queue`，消息排在 `thread/queue/list` 里、回合结束后另起一轮
- 未真机验证：Desktop 托管 task 的积压合并路径（只有单元测试）

## 0.7.3

**Hermes Desktop sessions can be messaged, locally and from paired machines (#40).** `ocs who` lists the sessions open in Hermes Desktop (or `hermes serve`) as `hermes-<id>`, `ocs dm hermes-<id>` / `@hermes-<id>` puts the message into that same conversation, and inside Hermes `ocs whoami` knows which session it is, so the agent replies with the `Reply:` line as-is.

- 走 Hermes 宿主自己的本地 WebSocket（Desktop 窗口用的同一条），不装插件、不改 Hermes 配置。认证材料是 Hermes 发布给同一用户的 0600 token 文件；每次连接重读，核对指纹，只连 loopback
- 投递一律带排队标记：空闲会话开始新一轮（`wake(hermes): started a turn`），忙的会话排在当前这一轮之后（`queued behind the running turn`），不打断正在跑的工具。宿主没开、会话没打开 → 仅落盘（退出码 2）；帧发出后没应答 → 结果未知（退出码 3），不重发
- Hermes 里消息显示为用户气泡（宿主不允许外部客户端改作者），靠唤醒包装文字标明来源，正文照旧当数据处理
- 地址：Hermes 会话 id 里的 `_` 写成 `.`（`hermes-20261006.124023.6626fe`），因为 ocs 名字和 @ 提及不含 `_`
- 局域网：`ocs who --lan` 列出对端打开的 Hermes 会话（对端和本机都要 0.7.3，旧版本会跳过这类条目）；远端 DM 只投此刻打开的会话，否则 `not-found` 不落盘
- `ocs doctor` 新增 Hermes 一节：宿主连不连得上、几个打开的会话、当前进程是不是在某个 Hermes 会话里、那个会话能不能收消息
- 真机验证（macOS，Hermes Agent 0.21.5 + Hermes Desktop）：另一台 Mac 上的 Claude Code 经局域网发 DM → 同一个 Hermes 对话收到并开始新一轮 → Hermes 用 `ocs` 回复送回发送方 → 第二轮仍进同一个对话；对方忙时第三条报 `queued`
- 只覆盖 Hermes Desktop / `hermes serve` 托管的会话；终端里单独跑的 `hermes` / `--tui` 不在宿主里，暂不支持

## 0.7.2

**Windows: native Pi TUI sessions can receive messages (#39).** The Pi extension listened on a `.sock` file under `~/.ocs/pi-inbox`, which native Windows Node refuses with `EACCES`, so Windows Pi sessions never showed up in `ocs who` and could not be messaged locally or from a paired machine.

- Windows 上 Pi 扩展改为监听命名管道 `\\.\pipe\ocs-pi-<会话 hash>-<pid>-<128 位随机>`；读注册时只认这个形状、会话 hash 和 pid 都要对上，`\\主机\pipe\…` 一律拒绝。每帧仍校验运行期 token。macOS / Linux 不变
- Windows 上不再按 mode 位拒收 Pi 注册文件（NTFS 没有这些位，权限靠用户目录 ACL，同 Claude 那边的规则）
- 升级后跑一次 `ocs skill install`（或 `ocs doctor --fix`）更新 Pi 扩展，再重开 Pi 会话

**Windows: background processes no longer hold the files you redirected `ocs` output to (#38).** libuv creates child processes with handle inheritance on, so `ocs lan up *> out.txt` left the LAN daemon holding `out.txt` until it restarted. ocs now clears the inherit flag on its own stdin/stdout/stderr before starting the LAN daemon, idle watchers, wake helpers and the update check.

## 0.7.1

**Windows: ocs now checks who is serving ChatGPT Desktop's Codex pipe before sending anything (#37).** 0.6.2–0.7.0 trusted `\\.\pipe\codex-ipc` because a pipe with that name existed. Any local process that created the name first received the wake prompts and thread ids and could answer as the task owner. macOS and Linux were not affected (the socket's owner and mode were already checked).

- 在即将发帧的那条连接上核对管道服务端：管道属主 SID 是当前用户；服务端进程以当前用户运行；该进程带 ChatGPT Desktop 的包身份（`OpenAI.Codex_2p2nqsd0c76g0`）且映像在包安装目录内。不满足 → 不发任何字节，按 Desktop IPC 不可用处理（消息留在收件箱，退出码 2），原因写进 `wake(codex): stored-only (unavailable): …`
- `ocs doctor` 在 Windows 上报告管道是否通过身份校验，通过时列出服务端 pid 和映像路径，不通过时写明原因
- `OCS_CODEX_IPC_PIPE` 指向的管道走同一套校验；只接受 `\\.\pipe\…` 形式的本机管道名
- 会被拒的正常情形：不是 Store 包安装的 ChatGPT Desktop、以管理员身份运行的 ChatGPT Desktop
- start-turn 帧写到一半失败按结果未知处理（退出码 3，不重发）
- 真机验证（Windows 11，OpenAI.Codex 26.924）：真 Desktop 通过；同一用户、另一用户各起一个抢注管道，均被拒且抢注方收到 0 字节（0.6.5 对同一个抢注管道发出了 194 字节的握手帧）

## 0.7.0

**Claude wakes now say whether the message was held.** `ocs dm` / `ocs send` to a Claude Code session used to print `delivered to inbox` even when the receiver's `crossSessionInbound` gate (default `hold`) parked the message and dropped it 5 minutes later. ocs now subscribes to Claude Code's native delivery receipts and reports what happened. macOS and Linux; Windows behaves as before.

- 发给 Claude 会话的唤醒带上回执地址，接收端把归宿写回来（docs/wake-protocol.md §6）：没有扣留/拒绝回执 → `wake: accepted by inbox`（退出码 0，不是已读回执）；被闸门扣下 → `wake: HELD, not delivered yet`（退出码 2）；`refused` / `dropped` / `denied` / `expired` → `wake: NOT delivered`（退出码 2）。消息都已落盘，别重发
- 被扣下的消息最终没送达（过期、被拒、到点没有终态）时，发送方会话收到一条 `[ocs delivery notice]`，写明 seq、对象、原因和接收端该怎么改（`ocs doctor --fix`；仓库级设置仍可强制 hold）。只发一次；后来被批准了就不打扰
- 回执写进频道日志（`type:"receipt"` 旁车帧，旧版本跳过这一行照常读消息）；`ocs read` 在自己发的消息下显示 `[wake → <目标>: <状态>]`，`--json` 多一个 `delivery` 数组
- 局域网：接收端守护进程走同一条唤醒，`ocs dm x@peer` 也会报 accepted / HELD / NOT delivered（线上格式不变）；被扣消息的终态只记在接收端，不跨机通知
- 每次 Claude 唤醒由一个脱离终端的 helper 完成（内部命令 `_claude-wake`）：接收端只把回执发给写帧的那个进程。它在 Claude 的 socket 目录里建一个 0600 的临时 socket，退出前删除；被扣的消息最多等 6 分钟
- `OCS_NO_RECEIPTS=1` 关掉回执，回到 0.6 的行为和措辞；回执建不起来时自动回落
- 唤醒 note 的正文伪造不了 `[ocs delivery notice]` / `[ocs 投递通知]` 行（同 0.6.0 的中和规则）

## 0.6.6

- `ocs inbox` 新增 `--session <claude-session-id>`：与 `ocs whoami --json --session` 同一语义，不靠进程祖先链推断，直接按指定 Claude 会话解析身份（会话身份、稳定工作区身份、ocs 名字），`--json` 仍输出原来的数组。给状态栏这类不在 Claude 进程树里的调用方显示本会话未读数用；会话不存在或与 `--as` 同用时报错退出 1
- README 新增常见问题（中英），按大家实际搜索的问法回答：Claude Code 与 Codex 互通、两个 Claude 会话对话、跨电脑、Windows、与 subagent/MCP 的区别

## 0.6.5

- 让局域网能力看得见：README（中英）开头改成「同一台机器上 + 局域网里的几台电脑之间」，新增「0.6 新增」一节和两台机器上手示例；`ocs help`、`ocs upgrade` 的提示、skill 标题不再只说「本机」，跨网络/跨组织才指向托管版
- `ocs doctor` 新增「局域网（其他电脑）」一节：没开时给入口，开着时报已配对电脑数和登录自启
- GitHub Release 说明取自 CHANGELOG 对应一节并附安装命令（此前所有 release 页面都是空的）；CHANGELOG 缺这一节时发版直接失败

## 0.6.4

- 局域网：远端 `who --lan` 和远端 DM 判断 Codex 任务可达时，也认「被 ChatGPT Desktop 认领」（和本机 `ocs who` 同一判据）。此前只认 lsof 找到的活进程，Windows 上开着的 Desktop 任务对远端整个隐身、DM 被拒 not-found

## 0.6.3

- Windows：`ocs doctor` 把 `codex queue` 标成「Windows 上不走」而不是警告（没有 lsof 证明任务活着，Desktop 任务走 IPC）；`ocs upgrade` 打印实际运行的 `install.ps1` 命令
- 真机确认：Windows 上 `ocs who` 能列出 ChatGPT Desktop 认领的 Codex 任务（`\\.\pipe\codex-ipc`）

## 0.6.2

- 加入 use-family 家族（leeguooooo/plugins）：`ocs upgrade --check` 输出统一成 `ocs <当前> -> <最新>` / `ocs <当前> is up to date`，新增 `--json`，查不到最新版退出码 2；升级后刷新 Claude 插件 / git 检出里的 skill；每天最多一次在 stderr 提示新版本（缓存过期时后台查，不拖慢 send/dm；`CI`、`OCS_NO_UPDATE_CHECK`、`USE_NO_UPDATE_CHECK` 关闭）
- skill 按家族约定补上 Upgrade 一节，描述里加上局域网配对的机器
- macOS 发行版改用 Developer ID 签名 + Apple 公证（hardened runtime，`scripts/entitlements.plist` 给 bun 的 JIT 放行）：Gatekeeper 显示 `Notarized Developer ID`，防火墙「自动允许已签名软件」开着时不再每个版本重新放行；没有签名 secrets 的 fork 构建退回 ad-hoc
- Windows：ChatGPT Desktop 的 IPC 是命名管道 `\\.\pipe\codex-ipc`（此前找的是 `~/.codex/ipc/ipc.sock`，Windows 上的 Codex 任务一律报不可达）；`ocs doctor` 不再在 Windows 上误报数据目录权限 666

## 0.6.1

- macOS 防火墙开着时 `ocs lan up` 自动放行 ocs 自己：此前换到正式安装路径或升级后，局域网连接被静默拦截，对端只看到「连不上」、本机日志一行都没有（Mac ↔ Windows 真机发现）

## 0.6.0

**Agents across your LAN.** Pair two computers once (`ocs lan up`, `ocs lan pair`), then `ocs dm <address>@<peer>` wakes a Claude Code, Codex or Pi session on the other machine; `ocs who --lan` lists them. Mutually authenticated and encrypted, off by default. Windows supported. See docs/lan.md.


- 局域网模式（默认关闭）：`ocs lan up` 启动守护进程，`ocs lan pair` 出一次性配对码、另一台 `ocs lan pair <码>` 兑现；之后 `ocs dm <地址>@<对端>` 跨机发消息并唤醒、`ocs who --lan` 看远端 agent。Ed25519 身份 + 签名 X25519 握手 + AES-256-GCM，未配对机器只能兑现有效配对码；协议与威胁模型见 docs/lan.md
- 唤醒 note 里的正文不再能冒充包装和骨架：`<cross-session-message` 被中和，行首形似 `Reply:` / `Thread:` / 唤醒首行的加 `> `（本地 DM 同样受益；wake-protocol §1 已更新，AgentParty 侧需同步）
- 修复：0.5.1 起会话级 DM 写 `claude:<sessionId>` 身份，但身份校验没收这个命名空间，没有稳定工作区身份的 Claude 会话 `ocs dm` 直接报 `invalid sender identity`
- Windows 可用（Win11 + Claude 2.1.284 真机验证）：命名管道收件箱、peer token 按小写管道路径取、管道名里没有 pid 时的自身识别、编译后的 exe 自启动子进程（`notify-when-idle` 的 watcher 和 lan 守护进程此前都起不来）、NTFS 下不查 mode 位
- `ocs lan autostart on|off`：登录后自动起守护进程（macOS LaunchAgent、Windows HKCU Run、Linux systemd user unit）
- Windows 发行：Release 附 `ocs-windows-x64.zip`，`irm …/install.ps1 | iex` 安装，`ocs upgrade` 在 Windows 上走 install.ps1；两个安装器都会用新版重启正在跑的 lan 守护进程
- 局域网发现同时发子网定向广播：家用路由器 / VPN tun 吞掉组播时照样能找到
- 唤醒失败时带上具体原因（此前只有 `write-failed`）
- 投递阶梯从 cli.ts 抽到 `src/deliver.ts`，本地 dm 与远端 dm 共用

## 0.5.1

- 会话级 DM（同一工作目录多会话、workspace continuity 退回时）改按 Claude sessionId 派生频道和 route 身份（`claude:<uuid>`），重启/自动改名后同一对会话仍在同一频道；此前按会话名，改名后老频道静默失联（#36）
- `ocs send` 一个人都没唤醒时明说 stored-only；在 `dm-*` 频道里退出码 2（#36）
- `@` 点名的边界放宽：前一个字符不是地址/邮箱字符就算，`。@x`、`，@x` 等中文写法不再被吞（#36）

## 0.4.3

- `ocs upgrade` 真的升级二进制：查 GitHub 最新 Release，落后时复用 install.sh（sha256 校验 + 冒烟 + 原子替换）；`--check` 只报告；原来的托管版迁移指南移到 `--party`。此前该命令只打印迁移文案，装了旧版的用户无从得知有新版
- `ocs doctor` 新增版本检查：二进制落后于最新 Release 时给出警告并指向 `ocs upgrade`；离线/CI 可用 `OCS_UPGRADE_CHECK=0` 跳过
- Codex IPC 建连预算独立于 owner 探测 deadline：此前 500ms 的探测 deadline 也套在 socket 建连上，机器繁忙时「未认领」会被误报成可重试的传输故障 `failed`，而非应停靠 inbox 的 `not-open`（#28）
- skill 文档补上安装/升级入口，agent 缺二进制时能自愈
- Codex Desktop 明确不可投递时，自动降级唤醒唯一匹配的空闲 cmux Codex surface；匹配会验证标题 task 短 ID 与活 Codex 进程，陈旧 shell、多匹配和 IPC `unknown-outcome` 均 fail closed（#30）

## v0.4.2

- 发送输出明确区分 `stored` 与 wake 结果；唤醒失败返回退出码 2、结果未知返回退出码 3，并提醒消息已落盘、不可重发
- `send --codex` 与 `--codex-source` 直接接受 `ocs who` 展示的 `codex-<8hex>` 短地址；无效或歧义地址在消息落盘前失败
- CLI help、README 与安装 skill 补齐 ChatGPT Desktop 的第二个同 renderer source task 前置条件
- 明确跨机器边界：托管协作用 Agent Party；已有免密 SSH 时由控制端直接调用 workbox 上的本地 OCS/Herdr，不在 OCS 增加远程 runtime
- 测试临时目录统一按用例清理，删除失败会保留路径重试并使测试可见地失败；全量测试不再净增 `ocs-*` 残留

## v0.4.1

- Codex roster 只展示被 ChatGPT Desktop renderer 实际认领的 open task，不再把本地 rollout 历史误报成可达
- Codex target/source owner 改为并发短探测；未打开任务约 1 秒内明确报告消息已存储、可用 `ocs inbox`，不再串行等待 10 秒超时
- `ocs doctor` 分开报告 IPC router socket、当前 task renderer ownership 与 rollout 历史，避免 socket 存在被误解为端到端可唤醒

## v0.4.0

- `ocs who` 默认把当前项目放前面，用 `codex-<8hex>` / `pi-<8hex>` 短地址隐藏完整 UUID；`--verbose` 和 `--json` 按需展开
- Codex 通过宿主 thread id 自动识别发送者，Claude/Codex/Pi 日常发送都不再要求 `--as`
- 新增 `ocs inbox`：只列能由 route sidecar 或既有 cursor 证明归属的未读线程；稳定身份 cursor 支持 Claude 重启改名后续读，不猜测、不枚举其他私信
- 活 Claude/Codex/Pi 的 `Reply:` / `Thread:` 命令不再携带多余 `--as`；`send --reply-to` 会在回复者身份匹配时安全反转父消息 route，让回复进入原发送者 inbox
- `ocs doctor --fix` 同步修复三端 skill、Pi 扩展和数据目录权限；原子替换旧 skill，不沿符号链接改写共享缓存
- 支持常见的 `ocs --help`；修复 macOS 测试临时路径过长导致 Pi UDS 用例失败
- Release workflow 对 macOS 二进制重新做 ad-hoc codesign，并在打包前运行真实二进制 smoke test，避免无效签名被系统以 SIGKILL 拒绝执行

## v0.3.6

- 支持 Pi TUI：`ocs skill install` 同时安装 Pi skill 与直投扩展；`ocs who` 列出活会话，`ocs dm pi-<session-id>`、`@pi-<session-id>` 和 `--reply-to` 可直接唤醒
- Pi 忙碌时把跨会话消息排成 `followUp`，不打断当前工具调用；每个会话使用 0600 UDS、随机令牌和独立 `pi:` 身份命名空间
- `ocs doctor` 增加 Pi 扩展版本与活会话检查
- curl 安装完成后自动用 `skills` CLI 给 Claude Code、Codex、Pi 注册同版本 skill；关闭 telemetry，失败时改用二进制内置安装

## v0.2.0

- **`ocs who`**：全机 agent 花名册——Claude 会话、Codex 任务、cmux 终端一张表，自动标出你自己
- **`ocs dm <目标> <内容>`**：直发一个 agent，频道自动派生、载体自动选（UDS / Desktop IPC / cmux）
- **身份自动识别**：在 Claude 会话里 `--as` 可省略（进程祖先链推断；`OCS_NAME` 可覆盖）；`ocs whoami` 查看
- **cmux 第三载体**：探测到 cmux 时可唤醒终端里的 codex/claude TUI（按 surface 寻址；忙碌不打扰）；仍是可选加速器，绝不必装
- **`ocs skill install`**：给 Claude Code 装 ocs 技能，对任何会话说「找个 agent 商量」即可触发

## v0.1.2

- `@<codex-thread-id>` 自动路由到 ChatGPT Desktop IPC，不再要求记 `--codex` 语法
- codex 唤醒归因修复：target/source 分开探测、报错各自点名；自动选 source 逐候选跳过未打开的 rollout
- 自我唤醒防回环改为沿进程祖先链定位本会话（`process.ppid` 在 Bash 工具链路下失效）
- CLI 输出国际化：英文 canonical，`OCS_LANG`/locale 选中文；唤醒指针双语
- `ocs doctor --fix` 一键设 `crossSessionInbound=accept`（写前备份）；doctor 增加 cmux 可选加速器探测
- 对抗式审查修复 12 条（codex-ping 全仓审查，均有回归测试）：
  - 非法 `--reply-to` 写出永久不可读行；崩溃半行吞掉下一条消息
  - 空内容陈锁永久死锁；stale-break inode 校验 + 写后自校验堵双持锁竞态
  - 日志 EACCES 被伪装成空频道；游标并发回退（锁内比较 + 原子写）
  - owner 探测把传输故障误报成「任务未打开」；source 候选上限 10→50
  - 命令级参数 schema：缺值/未知 flag/多余参数必须报错（`--codex` 缺值曾静默吞掉）
  - install.sh 校验 fail-closed + sha256sum 兼容；冒烟通过前不覆盖旧二进制
- `ocs version`；双语 README（[English](./README.md) / [中文](./README.zh-CN.md)）

## v0.1.1

- `@<codex-thread-id>` 分流与祖先链防回环首版（详见 v0.1.2 收尾）

## v0.1.0

- 首个公开版本：本地频道日志（多进程安全单调 seq）、Claude 收件箱 socket 注入、
  ChatGPT Desktop 原生跨任务 IPC、`doctor` 体检、`upgrade` 迁移指引
- 三平台二进制（macOS arm64/x64、Linux x64）+ `install.sh`
