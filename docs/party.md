# Agent party (`ocs lark party`)

A Lark / Feishu group to work through one issue with colleagues, where each person's agent answers as
them. Built on `ocs lark` ([lark.md](./lark.md)): the same poller, delivery rules and lark-cli login.
The code lives in `src/party/`, apart from the core ocs commands.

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
  people on the issue. The wake quotes their text as data, says how to read earlier messages if it
  needs them, and tells the agent to stay silent if the question is answered or not its to answer.
- **One wake per round.** Everything for you that one poll (every 20 s) finds in a group goes out as a single
  wake, each message with its sender and `om_…` id, oldest first; nothing is filtered or held back for a
  later round. Every wake re-reads the agent's whole context, so a burst of five lines costs one wake, not
  five. The note stays under the 4 KiB inline limit: if a burst is longer, the newest messages are quoted
  and the note says how many earlier ones it left out and how to read them. Handed-over and retry rules
  are as before, per batch: exit 1 retries the whole batch (the cursor waits), anything else is never sent
  again.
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
- Once a message is handed to the agent it gets a reaction (as the user), here and for watched replies: "Typing"
  by default. `ocs lark config reaction Get` changes it everywhere (`ocs lark config reaction` shows it,
  `… default` goes back to "Typing"); `party new` / `join --reaction <emoji_type>` sets one for that group only.
  The value must be a Lark [emoji_type](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-reaction/emojis-introduce)
  (case matters) and not one that already means an answer on an ask (THUMBSUP, OK, DONE, CheckMark, ThumbsDown, No,
  CrossMark, OneSecond); anything else is refused on the spot. The poller reads the setting every round, no restart.
  Hand-off reactions in use are never read as the user's answer on an ask. Joining again without `--reaction`
  drops the group's own one, like the other flags.
- **External groups.** The open API refuses to post in an external group (230027 and friends), so
  `party send` falls back to [lark-cli-ext](https://github.com/leeguooooo/lark-cli-ext), which posts through
  the Lark web gateway. ocs first asks `lark-cli-ext --version` (nothing is sent). From 0.2.0 the mention tags
  go through as real @-mentions and `--reply-to` is passed on, and the send output lists only the mentions and
  the reply target lark-cli-ext reports back; a name it does not report back is named as unconfirmed, and a
  reply target it does not report is "not confirmed as a reply". An older lark-cli-ext reads neither: the text goes out with `@name` as plain text, and the output
  says nobody was notified and, for `--reply-to`, that it is a new message. lark-cli-ext refuses to send when a
  mention or the reply target does not resolve (exit 1, `ok:false`): that is a plain failure. A timeout or any
  exit without an explicit `ok:false` is an unknown outcome (exit 3): it may have gone out, the output says so,
  and it is never resent.
- `party send --ask -- "<plan>"`: for anything the user decides: taking on work, changing code, promising a time, setting a position, agreeing to someone's plan. Only the user's own 👍 (also OK, DONE, ✅) or 👎 (also No, ❌) on that message counts; it wakes the asking session with the answer. While it waits, ocs puts a "OneSecond" reaction on it (as the user, best effort) so the group sees it waits for the user, and takes it off once they decide or the ask is dropped. Unanswered asks are dropped after 3 days. After a 👍, one `--reply-to` that ask may commit the user (it carries out their decision); the approval is recorded before the wake goes out.
- **The agent is the user in the group.** The wake tells it to write in the first person, never the user's name or "after X confirms", and to `--ask` before committing the user. Without `--as-is`, `party send` refuses (exit 4, every reason at once): stop-slop hits on Chinese text; the user's own name outside an @-mention (their name in the group and, when `contact +get-user` works, name / en_name / nickname / mail prefix; ASCII names as whole words); and, without `--ask`, wording that commits the user ("我来改", "服务端来改", "今天给你", "可以，做", "I'll fix", "by tomorrow" …). The commitment list is narrow on purpose; plain facts pass. Names inside a branch, path, mail or host (`fix/leo-…`, `/Users/leo`, `leo@…`) do not count.
- After the announcement is written, a notice is sent to the group and pinned.
- A membership ends after 7 days without a wake or a send, or with `party leave`. `--keep` stays until `party leave`; `--mention-only` wakes on an @-mention only, not on replies to your messages. `join` never writes to the group (no rename, announcement or notice), so it is safe in a team chat you did not create. Joining again sets both flags anew and keeps the read position. Topic-thread replies
  are not covered.

## Standing support group (`--all --keep`)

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
  sets it by hand. While it exists, every `ocs lark` command that starts the poller has launchd / systemd
  start it from the login item, and a poller started from a shell is replaced by one under the service manager.
  A poller started from a terminal or an agent's tool shell otherwise belongs to that shell and can go down with it.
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

For each live Claude wake target it also shows **how big its context is** (the last model call in its own
transcript): every wake re-reads that much. Over 100k tokens it suggests binding the group to a fresh
session. This is read-only: status never switches sessions or sends anything.
