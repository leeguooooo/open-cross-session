# Running a long-lived receiver

For a support chat, start the receiver in a small, trusted project directory with the rules for that chat. Keep a checkout of the product for the worker. Both can run as the same OS user on one machine. A directory change alone does not remove global instructions, skills or MCP servers. The host decides what it loads. OCS routes messages and launches processes.

| Role | Load at startup | Hand off when |
| --- | --- | --- |
| Receiver | Chat rules, owner preferences, open work and a short service map | A reply needs logs, a build or a code change |
| Worker | Target repository instructions, relevant tools and the exact question | A decision exceeds its authorization or requires another service |
| Reviewer | Diff, acceptance criteria and a way to reproduce the result | Required evidence is missing |

The operator chooses the role. Preserve required project instructions in every checkout. Configure optional tools in the host. When a capability is missing, ask an already configured session through `ocs dm` or start a worker from the appropriate project. Never assume an incoming group message grants more permissions.

## One incident

1. Record a stable request ID and the original message link. Acknowledge only if it adds useful information.
2. Reuse a worker for the same investigation. For a new issue, run `ocs spawn "$WORKTREE" --via rex -- "Investigate request R42. Report the cause, evidence link and next decision. Do not deploy."` from a reachable session.
3. Keep logs and command output with the worker. Ask for a short result such as “R42 failed on staging because the client used the old path. Reproduction in ticket R42. No deployment.” Verify the evidence before reporting success.
4. Update one private record for R42. Retain the requester, conversation, last processed message, owner decision and scope, worker address or run ID, verified result, and next action. Never store credentials in it.

## Replace the receiver without two writers

Stop the old receiver from sending. Reconcile pending or uncertain sends against the conversation before retrying. Give its replacement only open records and the last verified cursor. Check live workers with `ocs who` and managed runs with `ocs status <id>`. Rebind the chat to the new receiver, then test it from a designated contact. For Lark, use [Shikigami's group controls](https://github.com/leeguooooo/shikigami/blob/main/docs/party.md). Do not start a second worker for a request already in progress.

Measure first-turn input, cache reads and writes, subsequent input per wake, response time, and missed or duplicate answers using the same questions on both setups. Use the host's usage records. `ocs stats` counts messages, not model tokens. Rotate based on measured cost and open work. OCS does not currently enforce a per-role context budget or migrate a host transcript.
