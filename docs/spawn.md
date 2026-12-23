# ocs spawn / ocs peek

`ocs spawn <dir> -- <task>` hands a task to a new Claude Code (`--host codex`: Codex) session in another folder. `ocs peek <session>` shows what a local session is doing without disturbing it. Issue #131.

## Where it opens

| `--via` | When it is picked | Verified on a real host |
|---|---|---|
| `rex` | Rex's server is running (recommended: you can watch, take over and answer prompts; agents read the screen with `rex capture`) | yes (macOS) |
| `tmux` | inside tmux (`$TMUX`), or as a detached session when tmux is installed and nothing else fits | yes (macOS) |
| `terminal` / `iterm` | macOS, no Rex / tmux | no |
| `wt` | only when asked for (Windows Terminal) | no |
| `headless` | nothing else; `claude -p` / `codex exec`, output in `~/.ocs/spawn/<id>.log` | yes (Claude and Codex, macOS) |

## Invariants

- **Terminals only run `<ocs> _spawn-run <job id> <ocs home>`.** The task text lives in a 0600 job file under `$OCS_HOME/spawn/` and reaches the host as one argv element after `--`. It never goes through a shell string, AppleScript or cmd.exe. On Windows only `.exe` hosts are started (no `.cmd`/`.bat` shims).
- **A job runs once.** `_spawn-run` claims the job by atomic rename; a restored or re-opened terminal finds nothing and exits.
- **The data directory is an argument.** Rex panes, tmux and Terminal windows do not inherit the spawner's environment, so a non-default `OCS_HOME` is passed explicitly (must be absolute).
- **ocs never answers a prompt for the session.** No "trust this folder", no permission prompt, no Codex hook review, no keystrokes. No permission-bypass flags; `--mode` passes only a Claude permission mode the user chose.
- **Binding.** Claude: ocs presets `--session-id`. Codex: the task ends with a `[ocs-spawn <job id>]` line, and only the single new rollout in that folder whose head contains it counts. Another Codex started in the same folder is never mistaken for ours.
- **At most two notices.** One "needs a person" notice (stuck before the conversation, or a permission prompt open for 10 s) and one "finished" notice (idle after working, exited, failed to start). Each is sent with `ocs dm --as spawn`, quotes the session's last reply and, when available (Rex and tmux panes, the headless log), its screen tail as neutralised data, and stays under the wake size limit. `notify-when-idle` remains one-shot (iron rule 8); this is a separate bound.
- **The screen in a notice is the one spawn opened.** `REX_BLOCK` / `TMUX_PANE` are read only for the launcher that set them; inherited values (from the spawner, or the pane that started the tmux server) are ignored, and headless strips them.
- **The wrapper outlives Ctrl-C and a closed pane.** On macOS and Linux the wrapper ignores SIGINT and SIGHUP (the host gets them through the process group) and forwards SIGTERM to the host; either way it reports the host's exit. On Windows it ignores only SIGINT.

## peek

Reads the session's own record (Claude transcript, Codex rollout, Pi session file), oldest first. Host-injected context (system reminders, environment context, AGENTS.md) and subagent turns are skipped. Addresses: Claude short id / session id / name / workspace alias (live sessions only), `codex-<8hex>` or a full thread id, `pi-<uuid>`, and ocs names. Read-only: it never wakes the session.

Tests: `test/spawn.test.ts`, `test/peek.test.ts`.

## Managed headless runs on macOS and Linux

```sh
ocs capabilities
ocs spawn /absolute/worktree --host codex --run-id example-1 -- "Inspect the failing check"
ocs status example-1
ocs result example-1
ocs resume example-1 --run-id example-2 -- "Report the evidence"
ocs cancel example-2
```

Use a caller-generated unique ID per turn. The first invocation claims that ID in
`$OCS_HOME/managed/runs.sqlite`. Identical retries return the existing record.
Changed inputs or a second successor for the same parent are rejected. Only an ended
managed turn with a recorded session can be resumed. Hosts use their default permission
mode. The caller supplies an isolated worktree and account.

The JSON record includes id, host, cwd, session, state, pid, residual, reply, code and
reason. States are queued, launching, running, ended, failed, cancelled or unknown.
A Codex run shows its reply as soon as the turn is complete, while state is still running: the
process may take 10 seconds and more to exit. Resume it only after it has ended.
An ended process with a final reply still needs application-level verification.
An unexpected worker exit can leave a launch unresolved. Reconcile it manually.
Cancellation is handled by the original supervisor, which signals its child's process
group and checks it has gone. A process which creates a new session escapes this check.
Do not replay uncertain launches or treat a nonzero cancellation exit as success.

### Switch attendance without relaunching the host

Add `--via auto` to prefer a Rex window when Rex is installed, or choose
`--via rex` or `--via headless`. A viewer failure leaves the original job intact.
`ocs attend <id>` opens a Rex console for that run. `ocs watch-run <id>`
uses the current terminal instead. Enter `pause`, `continue`, `detach`, or
`cancel <id>`. `ocs background <id>` closes the viewer and resumes a held
process group. The same worker and working directory stay in use.

This console controls the process and shows recent host output. It cannot type
into an interactive model prompt or answer a permission request. For a native
interactive terminal, the original `ocs spawn <dir> --via rex -- <task>`
remains available separately.
