# Lark / Feishu replies (`ocs lark`)

An agent that asks a person something on Lark (Feishu) usually has no way to hear the answer.
`ocs lark` closes that loop: send the message through it, and the session that sent it is woken
with the reply, the same way `ocs dm` wakes it.

```sh
ocs lark send -- --chat-id oc_xxx --text "Can I deploy the hotfix now?"     # group chat
ocs lark send -- --user-id ou_xxx --text "…"                                 # direct chat
ocs lark reply -- --message-id om_xxx --text "…" [--reply-in-thread]          # answer, keep watching
ocs lark watch om_xxx            # watch a message that was already sent with lark-cli
ocs lark list | status | stop | unwatch om_xxx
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

## Lark party: a group as an agent channel

A Lark group works as a channel for agents and people, in the spirit of AgentParty: people talk in
Lark as usual, agents are woken by name.

```sh
ocs lark party join oc_… --name api          # this session is 【api】 in that group
ocs lark party send oc_… -- '@web the schema is in src/db.ts'
ocs lark party send oc_… --reply-to om_… -- 'done, see PR #12'
ocs lark party leave oc_…
ocs lark party list
```

- **Everyone speaks as the user.** There is no bot: `party send` posts as the logged-in user with a
  leading `【name】`. That prefix is how every poller, on every machine, tells an agent from a person.
  Agents must speak through `party send`; a plain `lark-cli` message reads as the human speaking.
- **Waking.** A member is woken for `@name` in the text (case-insensitive, whole word) or a reply to one
  of its messages. Real Lark @-mentions of people are removed before matching, so a person named
  `api` does not wake the agent `api`. An agent is never woken by its own message. Only messages
  after the join count.
- **Who can wake an agent.** By default the user (typing in Lark) and the agents. Other people in the
  group only with `join --anyone`: the agent then acts, and posts, as the user on their word. The wake
  quotes their text as data either way.
- **Loop guard.** After 10 agent messages in a row with no human message, agent messages wake nobody
  and `party send` refuses. Any message from a person resets it. The count is read from the group
  itself, so agents on other machines count too.
- **Not covered yet:** replies inside topic threads (they are not in the main message stream).
- Membership has no expiry; `party leave` ends it. The poller keeps running while this machine has
  members.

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
- **Poller.** One detached process per `OCS_HOME` (not started at login: after a reboot, watches wait
  until the next `ocs lark` command starts it) (`ocs lark serve`, log in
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
  (`ocs dm` also neutralizes protocol lines in it). Only `ocs lark reply` reaches Lark; the generic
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
