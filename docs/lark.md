# Lark / Feishu replies (`ocs lark`)

An agent that asks a person something on Lark (Feishu) usually has no way to hear the answer.
`ocs lark` closes that loop: send the message through it, and the session that sent it is woken
with the reply, the same way `ocs dm` wakes it.

```sh
ocs lark send -- --chat-id oc_xxx --text "Can I deploy the hotfix now?"     # group chat
ocs lark send -- --user-id ou_xxx --text "…"                                 # direct chat
ocs lark reply -- --message-id om_xxx --text "…" [--reply-in-thread]          # answer, keep watching
ocs lark watch om_xxx            # watch a message that was already sent with lark-cli
ocs lark list | status | stop | unwatch om_xxx | autostart on|off
```

Everything after `--` goes to `lark-cli im +messages-send` / `+messages-reply` unchanged, except
that `--as user` is added when no `--as` is given and `--format json` is always added. Options of
`ocs lark` itself go before the `--`:

- `--to <address>` wakes another ocs address instead of the sending session (needed from a plain shell).
- `--for <30m|8h|7d>` how long to watch (default 24 h). Each reply extends it by 24 h, but never past 7 days after sending.
- `--wide` also wakes on later messages in the chat that are not replies. Off by default, also for
  `--user-id`: sent as the user, a direct chat is that person's whole conversation with them.

Needs [lark-cli](https://github.com/larksuite/cli) logged in (`lark-cli auth login`). macOS and Linux.
Not on Windows yet: lark-cli is a `.cmd` shim there, and cmd.exe would re-parse the message text.

## Deciding when to watch, and when to stop

The agent decides; nobody has to tell it to.

- **Start.** `ocs lark send|reply` watch right away. When an agent sends with lark-cli directly (the
  lark-im skill does), a reminder after the command asks it to decide: a question, or asking someone
  to confirm, decide or do something → `ocs lark watch <om_id>`; a notification → nothing. The
  reminder never registers anything by itself.
- **Stop.** Every wake ends with `ocs lark unwatch <origin>` for when the agent has what it needed.
  `--once` (on `send`, `reply`, `watch`) ends the watch after the first reply is handed over, for a
  question one answer settles. Otherwise a watch ends 24 h after the last reply (at most 7 days).

Where the reminder comes from, per host:

| Host | Reminder after a lark-cli send | Set up |
|---|---|---|
| Claude Code | PostToolUse hook, `additionalContext` | `ocs lark hook install` |
| Codex | same hook in `$CODEX_HOME/hooks.json` | `ocs lark hook install`, then trust it once in `/hooks` |
| Pi | the ocs Pi extension appends it to the bash tool result | `ocs skill install` |
| OpenCode, Grok, Hermes, agy | no post-command hook used yet; the ocs skill tells the agent | `ocs skill install` |
| Cursor | open Cursor chats cannot be woken at all (docs/cursor.md) | — |

`ocs lark hook install` only changes the files of hosts that exist (`~/.claude/settings.json`,
`$CODEX_HOME/hooks.json`), adds one `PostToolUse` entry with matcher `Bash`, keeps everything else,
backs the file up first and refuses a file that is not a JSON object. `ocs lark hook uninstall`
removes only that entry. The hook prints nothing for any other command and never fails the tool call.

## Lark party: one group per issue, everyone as themselves

A Lark group to work through one issue with colleagues. Each person takes part as themselves, and
their AI agent, if they bring one, speaks as them too: nothing marks a message as written by an agent.

```sh
ocs lark party new "登录接口 500" --with karl,amy@corp.com   # private group 【Agent Party】登录接口 500, how-to in the announcement, this session joins
ocs lark party join oc_…                                      # a colleague's agent joins (from the announcement)
ocs lark party join oc_… --keep --mention-only                # someone else's group you are already in: listen for @you only, no expiry
ocs lark party invite oc_… --with tony                        # add people later
ocs lark party announce oc_…                                  # how-to (and the 【Agent Party】 name) for a group made outside ocs
ocs lark party read oc_…                                      # latest messages, quoted as data
ocs lark party send oc_… --reply-to om_… -- '@karl token 格式在 auth.ts 第 40 行'
ocs lark party resume oc_… | leave oc_… | list
ocs lark party join oc_… --to claude-… --all --keep           # standing support group: every message wakes, never expires
```

- **Waking.** A real Lark @-mention of you (`mentions[].id` is your open_id) or a reply to one of your
  messages wakes the session that joined the group on this machine. With `--all` (on `new` / `join`)
  every message in the group wakes it, under the same filters below (not your own, not apps, not other
  tenants, not system messages). One session per group and machine;
  a later `join` takes it over. Your own messages, whether you typed them or your agent sent them,
  never wake you. Apps and people from another tenant do not wake you; @all does not.
- **Anyone in the group can wake your agent**, and it answers as you. Keep the group private and to the
  people on the issue. The wake quotes their text as data and tells the agent to read the latest
  messages first and to stay silent if the question is answered or not its to answer.
- **Mentions.** `party send` turns `@name` into a real Lark mention when exactly one group member has
  that name (case-insensitive); several matches refuse the send (write `@ou_…`), unknown names stay
  plain text. Mention tags the agent writes itself are made inert. The body goes as `--content` JSON,
  so a leading `@` is never read as a file by lark-cli.
- **Loop guard, local.** Your agent may send 10 messages to a group in a row. A message you type in Lark
  yourself resets it, or `party resume`. The count is taken before lark-cli runs and the send is marked
  in flight, so the poller never mistakes your agent's fresh message for you typing. A send that timed
  out stays counted and is never retried.
- **How-to.** `party new` writes the steps to join (install ocs and lark-cli, log in, join) into the group
  announcement; that needs the `im:chat.announcement:read`/`write_only` scopes (they may wait for admin
  approval). Without them it posts the steps and pins the message.
- Once a message is handed to the agent it gets a "Typing" reaction (as the user), here and for watched replies.
- `party send --ask -- "<question>"`: for a change the agent cannot decide alone. Only the user's own 👍 (also OK, DONE, ✅) or 👎 (also No, ❌) on that message counts; it wakes the asking session with the answer. Unanswered asks are dropped after 3 days.
- After the announcement is written, a notice is sent to the group and pinned.
- A membership ends after 7 days without a wake or a send, or with `party leave`. `--keep` stays until `party leave`; `--mention-only` wakes on an @-mention only, not on replies to your messages. `join` never writes to the group (no rename, announcement or notice), so it is safe in a team chat you did not create. Joining again sets both flags anew and keeps the read position. Topic-thread replies
  are not covered.

### Standing support group (`--all --keep`)

For a group that should keep waking one session for as long as it exists, such as a service's support
group where anyone may ask at any time:

```sh
ocs lark party join oc_… --to claude-32509db2 --all --keep
```

- `--all`: every message people post wakes the session, not only @-mentions and replies. It cannot be
  combined with `--mention-only`.
- `--keep`: the membership never expires for lack of activity; only `party leave` ends it. `party new`
  takes both flags too.
- `new` / `join` set the flags exactly as given: joining again without them turns them off.
- While a `--keep` membership exists, the poller starts at login: a LaunchAgent
  `~/Library/LaunchAgents/com.leeguooooo.ocs.lark.plist` on macOS, a systemd user unit
  `ocs-lark.service` on Linux. It runs `ocs lark serve` (RunAtLoad, no KeepAlive, so `ocs lark stop`
  really stops it). The join writes it; leaving the last `--keep` group removes it (a plain join leaves it alone). `ocs lark autostart on|off`
  sets it by hand.
- Loop guard: in an `--all` group your agent may send 10 messages per rolling hour (instead of 10 in a row
  until you speak), so answering people all day does not pause it, while a fast agent-to-agent exchange
  still stops after 10. Typing in the group yourself or `party resume` clears it as before.
- A watch on the same chat would wake the session a second time; the join lists them with the
  `ocs lark unwatch` command to remove them.
- The poller started at login writes to `$OCS_HOME/lark/poller.log`. A poller still running an older ocs
  (after `ocs upgrade`) is replaced by the next `ocs lark` command that starts the poller.

`ocs lark status` shows each group with its mode, whether login start is on, a paused loop guard, and
**wake targets that are not running**: an owner that `ocs who` does not list, and owners whose wakes
`ocs dm` parked because no session was live (stored in that address's DM channel, nobody has seen them).
Rebind with `party join <oc_chat> --to <address>`.

## Why polling, not events

lark-cli can stream events (`lark-cli event consume im.message.receive_v1`), but a Lark app accepts
only **one** event connection across all machines, and the app shared by a team is usually already
connected somewhere else (lark-cli then refuses with "another event bus is already connected").
Creating a separate app per user is the alternative we chose not to require. So `ocs lark` reads
messages with `lark-cli im` like a person scrolling the chat: no app, no subscription, no public URL.
The price is latency: a reply arrives within one poll interval (20 s by default).

## How it works

- **Registration.** `send` / `reply` / `watch` store the message id, chat, sending identity and the
  owner in `$OCS_HOME/lark/state.json`. The owner is the sending session's stable short id
  (`claude-<8hex>`, `codex-<8hex>`, …), not its renameable name. The command then makes sure the
  poller is running.
- **Poller.** One detached process per `OCS_HOME` (started at login only while a `--keep` party exists;
  otherwise after a reboot watches wait until the next `ocs lark` command starts it) (`ocs lark serve`, log in
  `$OCS_HOME/lark/poller.log`). Each round it looks up registered messages with `+messages-mget`
  (position and thread), lists each watched chat once with `+chat-messages-list` from the last seen
  `message_position`, and lists each thread with `+threads-messages-list`. Replies made "in thread"
  never show up in the main chat listing, so threads are read separately. When a listing has more
  pages than one round reads, the next round continues from the newest message read. It exits after 30 minutes
  without watched messages; the next `send` starts it again.
- **Routing.** A message is delivered to the newest watch whose message (or an earlier reply routed
  to it) it replies to; else to the watch of its thread; else, for `--wide` watches only, to the
  newest one sent before it. Plain chatter in a group wakes nobody. Messages from the identity the
  watch sent with are skipped (with `--as user`, that is you; a bot of the same app answering is a
  real reply and is delivered).
- **Delivery.** `ocs dm --as lark -- <owner> <note>`. The note starts with who answered and the
  `ocs lark reply` command to answer, then the Lark text quoted line by line (`> `) and labelled as
  written by a Lark user, not as an instruction; it is capped at 2500 bytes so the note is never cut
  (`ocs dm` also neutralizes protocol lines in it). The poller runs `ocs dm --json`: a wake that `ocs dm` parked
  because the owner has no live session exits 0 but is recorded, and `ocs lark status` shows it. Only `ocs lark reply` reaches Lark; the generic
  `Reply: ocs send …` line of the wake does not. `lark` is a reserved address.

### Delivery rules (same as the other receivers)

An id is marked in flight before the dm runs. Exit 0, 2 (stored, wake failed) and 3 (stored, outcome
unknown) and a dm timeout all count as handed over and are **never resent**. Only exit 1 (nothing
stored) or a dm that never started is retried, at most 5 times, and the chat cursor does not move past
it meanwhile. In-flight ids left by a crashed poller are treated as handed over.

### Identity

`--as user` (the default) sends and reads as the logged-in person. It sees every chat that person
is in, needs no @mention and no extra app permission. Because your own messages are skipped, an
agent that asks *you* (the logged-in person) must send `--as bot` instead. `--as bot` sends as the app's bot; it only
sees chats the bot is in, and if the app's event connection is held by another service (for example
a bot that answers questions), that service also receives every reply and may answer it.

When lark-cli reports an authentication problem (an expired user token, say), the owners of the
watched messages are told once an hour, and polling resumes by itself after `lark-cli auth login`.

## Files

`$OCS_HOME/lark/state.json` (watches, cursors, handled ids), `state.lock`, `poller.json` (pid,
interval, last error), `poller.log`. `OCS_LARK_CLI` overrides the lark-cli path; otherwise PATH,
`~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin` are searched.
