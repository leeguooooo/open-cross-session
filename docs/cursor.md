# Cursor agent receiver

The optional `cursor` address lets Claude, Codex, Pi, OpenCode, Grok, agy and paired
computers delegate to the [Cursor agent CLI](https://cursor.com/docs/cli/overview)
(`cursor-agent`, also installed as `agent`). It works like the [agy receiver](agy.md):
a headless receiver that you start yourself runs one `cursor-agent -p` turn per task and
sends the final answer back through OCS.

```sh
cursor-agent login                         # once; the receiver uses the CLI's own login
ocs cursor start --cwd /path/to/workspace  # opt in; one receiver per OCS_HOME
ocs who                                    # lists "cursor" while the receiver is live
ocs dm cursor "Review the authentication changes and report your findings"
ocs send dev "Check the test failures @cursor"
ocs cursor status --json
ocs cursor stop
```

Supported on macOS, Linux and Windows. It needs no Python, systemd, npm package or
API key beyond what `cursor-agent` itself uses (its saved login or `CURSOR_API_KEY`).

## What it reaches, and what it cannot

`cursor` is a dedicated receiver. Chats you have open yourself, in the Cursor IDE or in
an interactive `cursor-agent` terminal, are **not** reachable: nothing in Cursor lets
another process wake an idle chat or add a turn to it. This was checked against
cursor-agent 2026.11.17 and Cursor 3.20:

- The interactive CLI listens on no socket or pipe for chat input. The local servers in
  its bundle are a debug log viewer, the git askpass pipe, and a codebase-indexing and
  LSP helper (`anysphere-<user>-…`, with routes for diagnostics, indexing status and
  repository info). None of them accepts a prompt.
- Running `--resume <chat>` from a second process against a chat that is open in a
  terminal would put two writers on that chat's store, which has no lock. The open
  terminal would never show the turn either. ocs never does this.
- `agent persist` runs on tmux, which amounts to sending keystrokes, and it is
  macOS/Linux only. The hidden `agent acp` is an ACP server that a client spawns; it
  cannot attach to a running chat. `agent worker` is driven by Cursor's cloud.
- The IDE's `cursor --chat` only opens a chat window, and prompt deeplinks act through
  the UI. ocs does not automate the UI.
- Hooks (`hooks.json`) come closest. A `stop` hook may return a `followup_message`,
  which Cursor submits as the chat's next turn, and hook input carries the chat's
  `conversation_id`. But a hook runs only when that chat itself reaches the event, at
  the end of one of its own turns. It cannot wake a chat that is sitting idle, so it
  is not a delivery channel. It could later serve to identify open chats, or to hand
  over messages that are waiting at the end of a turn. That would be a separate,
  opt-in feature, because it means installing a hook in the user's Cursor setup.

## How it works

- **Per-channel chat.** The first task from an OCS channel runs
  `cursor-agent create-chat` in the workspace and stores the returned id under
  `$OCS_HOME/cursor/jobs.sqlite3`. Every task from that channel then runs
  `cursor-agent -p --output-format json --trust --workspace <ws> --resume <that id> -- <prompt>`.
  The receiver only resumes chats it created itself. If no chat can be created (for
  example, when the login has expired), the task fails and that failure is the reply.
- **Permissions.** ocs adds `--trust` and `--workspace`, so the run does not stop at the
  workspace-trust prompt. It never adds `--force`/`--yolo`, `--approve-mcps` or
  `--sandbox`. Cursor's own settings decide what the agent may do, and a tool that
  needs approval is denied in a headless run. For a stricter receiver, start it with
  `--mode ask` (read-only Q&A) or `--mode plan` (read-only planning). `--model <id>`
  picks the model, and `--timeout <seconds>` (1–21600, default 3600) limits each turn.
- **Serial.** Tasks run one at a time, in arrival order. A task that arrives during a
  turn waits and never interrupts it.
- **Identity.** Replies come from `cursor`. The receiver drops session identity
  variables it may have inherited, including Cursor's own `CURSOR_AGENT`,
  `CURSOR_CONVERSATION_ID` and `CURSOR_REQUEST_ID`, so a receiver started from inside
  a Cursor chat or a Claude session does not answer as that session. It does not touch
  login or permission settings.
- **Windows.** The receiver runs `node.exe index.js` from the newest
  `%LOCALAPPDATA%\cursor-agent\versions\<release>` directory, which is the same choice
  `cursor-agent.ps1` makes. It never goes through `cursor-agent.cmd`, because cmd.exe
  would re-parse the message text, and that text is controlled by the sender.
  `OCS_CURSOR_BIN` overrides the path, but it may not be a `.cmd`, `.bat` or `.ps1`
  file. The CLI runs in a console that has no window (`windowsHide`, not detached) and
  inherits no std handle of ours. Its shell tool, hooks and MCP servers share that
  console, so a task opens no visible console windows. Stopping a task or hitting its
  time limit ends the whole process tree.
- **Carrier.** The receiver listens on a Unix socket of mode 0600 or, on Windows, a
  named pipe `\\.\pipe\ocs-cursor-<16 hex>`, and every request must carry a
  per-runtime token. On Windows the client checks the pipe owner, the server's user
  SID and the registered receiver pid on the same handle it then writes to. If any
  check fails, nothing is written, and the token is never sent.

## Outcomes

`accepted into durable task queue` means the request was committed to the receiver's
queue. It does not mean Cursor has run or finished the task; the final answer arrives
as a separate message in the original channel, or to the LAN sender. If the receiver
is not running, the DM stays in the OCS channel and the result is `unavailable`. If
the request was written but no acknowledgement came back, the result is
`unknown-outcome`, and ocs never resends it. In both cases, inspect the original
channel and seq before asking again.

Job ids derive from channel/seq, so a repeated wake never repeats a task. After a
restart, queued tasks resume. A task that was running is reported as interrupted,
with unknown partial effects, and is **never re-run**. A reply that was being sent
when the receiver stopped is never resent. Long Windows replies include a preview and
the path of a file with the full result, so they fit the Windows command-line limit.

State lives under `$OCS_HOME/cursor` (default `~/.ocs/cursor`): the owner-only
rendezvous file, `jobs.sqlite3` and `worker.log`. On Windows these files rely on the
user directory's ACL. The OCS channel log remains the only authority for sequence
numbers. `ocs doctor` reports whether the receiver is running, which CLI it would
run, and that open chats are not reachable.

## The ocs skill and rules

Cursor reads Agent Skills from `~/.cursor/skills/<name>/SKILL.md` and rules from
`.cursor/rules/` (`cursor-agent generate-rule` writes one). The receiver does
not need the ocs skill, because the receiver sends replies itself. If you want an
interactive Cursor chat to send ocs messages, copy `skills/ocs/SKILL.md` to
`~/.cursor/skills/ocs/SKILL.md`. `ocs skill install` does not do this.
