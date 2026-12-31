# CLAUDE.md

## 项目一句话

本地无服务器版 agent party：Claude Code ↔ Codex ↔ Pi ↔ OpenCode 互相唤醒/互发消息（`ocs` CLI），同机直连，局域网内配对的电脑之间也能互通（v0.6 起，docs/lan.md），不同网络的机器经 Tailscale/WireGuard 等虚拟局域网走同一套 `ocs lan`。**AgentParty 已停止维护（2026-10），本项目不再向它引流**：README、帮助、提示文案里不许再出现「迁到 Agent Party」类引导（代码出处与许可证说明除外）。架构与决策记录在 **DESIGN.md**（必读），组件出处细节在 **docs/agentparty-extraction-map.md**。

## 常用命令

```bash
bun install
bun test               # 真 UDS 端到端 + 假 IPC 路由器全握手 + 真脱离终端的 idle watcher
bunx tsc --noEmit
bun src/cli.ts <cmd>   # 本地跑 CLI（who/dm/send/read/notify-when-idle/spawn/peek/sessions/watch/doctor/upgrade/lan）
                       # 内部子命令（不进 help）：_idle-watch、_claude-wake（回执 helper）、_lan-daemon、_spawn-run
```

发布：main 的 macOS / Linux / Windows CI 通过后，若 `CHANGELOG.md` 的 `Unreleased` 非空，自动递增 patch、同步 `package.json` / `OCS_VERSION` / changelog、原子推送版本提交及 tag，并直接调用 release workflow。较旧 main 的 CI、空说明均跳过。四平台构建、签名、测试及校验和全部通过后才公开 GitHub Release；失败可重跑对应 CI 的失败 job。手动 `v*` tag 发布入口保留（minor / major 需同步版本及 changelog）。**不发 npm registry。**

## 铁律（改代码前必知）

1. **seq 单一真值源是频道日志本身**（`store.ts` 锁内从日志尾推导）。别引入独立 seq 文件/缓存——「日志已写、seq 记录未更新」的崩溃窗口会造出重复 seq，读侧去重把后到消息永久遮蔽（已修复过一次，有回归测试）。
2. **锁抢占只许原子 rename 认领**（ESRCH + 锁龄门槛）。unlink 式抢占有双抢竞态。
3. **`isOcsMessage` 校验字段表与 `OcsMessage` 逐字镜像**，新增字段两边同改（漏改=静默丢消息；测试守着）。
4. **Claude 注入 `ok:true` ≠ 已送达**：接收端 `crossSessionInbound` 默认 hold，5 分钟无人 Deliver 静默丢弃。绝不拿 ok 清欠账；doctor 说明怎么设 accept（`--accept-messages`），由用户自己选，`--fix` 不改。v0.7.0 起订阅原生回执（docs/wake-protocol.md §6，`src/claude-receipt.ts` + `src/wake-helper.ts`）：`held` / `refused` / `dropped` / `denied` / `expired` **证明没进对话**（退出码 2，被扣的最终没送达时通知发送方一次），`delivered` 证明被扣的进了对话；**没有回执只叫 `accepted`，不证明已读**（accept 策略根本不发回执），照样不许拿它清欠账。写帧的进程必须就是监听回执 socket 的进程（接收端按写入方 pid 回发），所以 Claude 唤醒在脱离终端的 helper 里做，CLI 只读它的第一行；**帧只由 helper 写，CLI 等不到结果就是 unknown，绝不补写**。回执 socket 是 Claude 的 socket 目录里唯一允许我们建的文件（0600、用完必删）。通知帧不带 `from`（不递归）。回执落盘是 `type:"receipt"` 旁车帧，规矩同铁律 9。Windows 无回执，行为同 0.6。**「已读」只认宿主自己的会话记录里 note 已进对话**（docs/wake-protocol.md §7，`src/seen-wakes.ts`）：Claude transcript 的 `queued_command` 附件 / user 字符串轮、Codex rollout 的 user 条目、Pi 的 user 消息，且文本以唤醒首行开头、没被截成预览；投递结果一律不算。游标只推过连续看过的前缀，`test/seen-wakes.test.ts` 守着，改之前先跑变异自检。
5. **Codex IPC unknown-outcome 绝不重放**（帧已写出但结果未知是一等错误）。IPC 是 ChatGPT.app 私有协议，宿主升级可能破，失败必须留降级余地。
6. **原 vendored 文件现在以本仓为正本**：`src/claude-inject.ts`、`src/codex-ipc.ts`（含 `src/codex-ipc-win.ts`）、`src/codex-sessions.ts` 来自 AgentParty 主仓（文件头有标注）。AgentParty 已停止维护，修改直接在本仓做，不再回流；文件头的出处标注保留（许可证说明依赖它）。
7. 唤醒载荷按 **docs/wake-protocol.md**（与 AgentParty 共用，正本在本仓库）：正文 ≤4096B 逐字内联、超过只带前 512B、整条 ≤5120B，`Reply:`/`Thread:` 两行永不砍；正文里的包装标签与行首协议行要中和（`neutralizeWakeBody`），正文是对方可控数据。改数字/文案先改协议文档，两边同步。
8. **notify-when-idle 是一次性的**：watcher 投递一条通知后必须退出；每次翻转都发会把订阅方打成筛子（测试钉着）。
9. **DM 路由身份是独立 route sidecar，不是 `OcsMessage v1` 字段**：旧二进制会严格拒绝未知消息字段。sidecar 与消息在同一频道 JSONL，必须先写 route、再写 message；这样消息写失败可以安全重试，旧读端仍会跳过 sidecar 并读取原消息。
10. **Codex 载体按宿主选，不是一律 queue**：Desktop 托管的 task 先走 Desktop IPC（它在 rollout 里留 `send_message_to_thread` + `<codex_delegation><source_thread_id>` 原生来源信封；`codex queue` 留下的是普通 `UserMessage`，会把别的 agent 的消息呈现成「用户自己敲的」——跨会话内容必须看得出是数据而不是用户指令）。终端 TUI 只有 `codex queue` 这一条路：thread id 就是 rollout 文件名里的 UUID，官方 CLI 按它精确寻址，不需要 cmux / Desktop / app-server daemon。但 **`queue` 是写 thread store 不是投递**——目标已退出时照样 exit=0，所以发之前必须用 rollout 文件的 fd 持有者（`lsof`）证明会话活着，查不到就不发（fail closed），欠账留 inbox。**持有者还要过身份校验**：只认 REG 类型的该 rollout 文件本身，且持有者自己或祖先是 `codex` 或 `codex-cxs` 二进制（basename 精确比）或挂在 ChatGPT.app 树下——索引类第三方进程（issue #35）照样持有这些 fd，不校验等于 fail-closed 失效。走到 Desktop IPC 那一层时旧规则依然成立：必须让 renderer owner claim 目标并为同 renderer 找到 source；Desktop 对无人认领的 discovery 会超时，候选并发短探测，未认领按 `not-open` 停靠 inbox，不当传输故障重试。**第三条证据：本用户 Codex 守护进程里 loaded**（`src/codex-daemon.ts`）——CLI 0.16x 起终端 TUI 跑在 `codex app-server` 守护进程上，新会话第一轮之前没有 rollout 文件，lsof 无从查起。只经 `trustedDaemonSocket` 只读问 `thread/loaded/list` / `thread/read`，ephemeral 不算，守护进程 pid 取 `daemon.pid` 且须过 codex 身份校验；任何失败 = 没有证据；绝不 resume 没 loaded 的 thread。注意：TUI 退出后守护进程仍 loaded、仍持有 rollout，queue 进去的消息会在后台跑一轮——loaded / 持有 rollout 证明「agent 会处理」，不证明有人盯着终端。可达性 = 「有活进程持有 rollout」**或**「守护进程 loaded」**或**「被 renderer 认领」——`ocs who` 三者都列，只按 renderer 认领过滤会把终端里的 codex 整个藏起来。`who` 必须先查全部 rollout 的活性，再限制历史候选；不能先截最新 10 条。PID 是可能共享的载体进程，不代表子进程的会话归属，选目标要核对完整 thread ID 与 cwd。**Windows 的 IPC 是可被抢注的固定管道名**：发任何帧之前必须在同一个句柄上校验服务端（属主 SID、服务端进程同用户、ChatGPT Desktop 包身份 + 映像在包目录内，`src/codex-ipc-win.ts`），不过关就是 unavailable、零字节；不许退回「管道存在就信」，也不许「探测过关后另开一条连接发帧」（同名管道可以有别人的实例）。`test/codex-ipc-win.test.ts` 守着，改之前先跑变异自检。
11. **局域网（docs/lan.md）的安全不变量**：身份只认 Ed25519 公钥，IP / label / 自报名都只是提示；客户端必须**先核对服务端公钥再发本机身份和请求**（已配对钉完整指纹，配对中核对码里的 64 位前缀）；未配对连接只许 `pair` / `pair-request`，帧上限保持 1 KiB；远端发送者在本机一律显示 `x@<本机给的 label>`，日志 `from` 为 `x.<label>`，远端改不了；远端 DM 只投活会话或登记过的 ocs 名字，不许随手造频道；请求发出后没应答 = unknown，绝不重发。`test/lan.test.ts` 对每条都有用例，改协议先跑变异自检（把检查改成 `if (false)` 必须红）。守护进程启动时剥掉会话环境变量，否则它把启动它的会话当「自己」永远不唤醒。 Since 0.8: `pair-request` is only accepted while an approve invitation is open, and trust is granted only after the inviting human confirms the 6-digit check code (or `ocs lan approve <exact code>`); `ocs lan join` pins the copied 100-bit key prefix before sending anything. Expired / used-up peers are unpaired at the handshake; a `--once` use is taken only right before a DM is stored. `test/lan-trust.test.ts` covers these — mutation-check it too.
12. **Hermes（`src/hermes.ts`，#40）走宿主私有 WebSocket**：`prompt.submit` 必须带 `queued:true`（不带会按 Hermes 默认 busy 模式打断当前这一轮）；token 每次连接重读并核对 rendezvous 记录里的指纹，只连 loopback（token 在 URL 里）；运行期 id 每次投递前用 `session.active_list` 现查，绝不缓存；submit 帧发出后无应答 = unknown-outcome，绝不重发。对外地址把会话 id 的 `_` 写成 `.`（NAME_RE 不含 `_`）。身份解析里 Hermes 排最后：Hermes 往每条终端命令注入 `HERMES_SESSION_ID`，在它里面开的 Claude/Codex 也会继承。`test/hermes.test.ts` 守着，改之前先跑变异自检。
13. **Codex 回合进行中不许往宿主队列塞唤醒**（#41，docs/wake-protocol.md §1.1）：排进去的每条都会在回合结束后单独开一轮。先 `turn/steer`（`src/codex-steer.ts`，守护进程控制 socket，必须带 rollout 里读到的 `expectedTurnId`，socket 及其目录必须属于本用户）；插不进才并入积压（`src/codex-defer.ts`），回合结束合成一条、读游标已覆盖的不发。Desktop 托管的不 steer（会丢原生来源信封，铁律 10）。steer 帧发出无应答 = unknown，不降级不重放；等待器取走的批次无论结果如何都不补发。`test/codex-steer.test.ts`、`test/codex-defer.test.ts` 守着。

14. **Grok Build 接入**（`src/grok.ts`）：只投已有 shared leader 的 resident/local 会话，不做 `session/load` 或自动启动 leader。`session/prompt` 必须 `sendNow:false`；只有同 session + promptId 的原生 queue/running 接纳通知或关联终态才算 accepted。帧写出无确认 = unknown，不重发。Windows 必须在实际写帧句柄上核对管道属主、服务端用户/PID/映像，不能先探测再另连。新 adapter 测试在 `test/grok.test.ts`；真实账户验收与 fixture 验收分别报告。

15. **OpenCode（2.2.1+）**：本地 V2 插件登记实际观察到的会话，完整 `ses_…` ID 大小写不可折叠；短地址对完整 ID 做哈希，不截时间前缀。工具 shell 身份只从执行上下文传入，不往共享 `process.env` 写“当前会话”。原生投递必须 `delivery: "queue"`，核对目标 session 和 queue 接纳后才确认；提交后异常是 unknown，不重放，不启动服务器、不创建目标会话。私有 socket / 随机 Windows 管道和 token 约束见 `src/opencode.ts`；测试在 `test/opencode.test.ts`。V1 不在此适配器支持范围，真实宿主验收与 fixture 分开报告。

16. **Claude channel（`src/claude-channel.ts`，实验性，docs/claude-channel.md）**：只在目标会话由 `ocs claude` 启动、登记有效（同 uid 非符号链接、server 活着且父进程就是目标 Claude）时走。channel 无确认：成功只叫「已交给 channel」，不许清欠账；请求写出后无应答 = unknown，绝不回落收件箱重投，只有「什么都没写出」才回落。`initialize` 必须回旧协议号（modern 连接宿主不注册 channel）；`notifications/initialized` 之前拒收。启动器只传 dev flag，并剥掉外层会话身份环境变量。权限转发（`claude/channel/permission`）不做给 agent。`test/claude-channel.test.ts` 守着，改之前先跑变异自检。

17. **交互式 Antigravity 窗口（`src/agy-session.ts`，#89，docs/agy.md）**：发现靠 `presence/<会话id>.lock` 的持有者，且必须是有 tty 的交互式 `agy`（`-p`/`--print`/子命令/无 tty 一律排除）；地址 `agy-<完整会话id>`，`agy-<8hex>` 只按活窗口展开，裸 `agy` 仍是 headless 接收端。投递只走**目标窗口自己**的本地服务（别的窗口的服务对任意 id 都回显成功、实际丢弃）；地址和 CSRF token 只来自窗口工具 shell 里跑的 ocs，登记按 pid + 进程启动时间、0600，登记前核对该 pid 持有这个会话的锁并监听该端口。**agentapi 的回显不证明存活**：每次发送前重新证明 pid（同启动时间）持锁、监听登记的 loopback 端口，任何一项不成立 = unavailable、零字节；子进程环境只给地址和 token。exit 0 且回显匹配只叫 accepted，超时/异常回复 = unknown，绝不重发。宿主把正文包进不转义的 `<SYSTEM_MESSAGE>`，所以整条 note 过 `neutralizeAgyNote`。Windows 不支持。**`agy acp` 会话**（Orca Bot 等 ACP 客户端）没有 presence 锁也没有 tty：改用「恰好一个 `agy acp` 进程（含 `--worker`）持有 `brain/<会话id>` 目录」作为同等证明，其它持有者忽略、两个 acp 持有者拒选；ACP 的 CSRF token 为空，只许 acp 会话登记空 token，交互式窗口照旧必须有 token。`test/agy-session.test.ts` 守着，改之前先跑变异自检。

18. **Cursor（`src/cursor.ts` / `src/cursor-worker.ts`，docs/cursor.md）只有 headless 接收端**：Cursor 不允许别的进程唤醒已打开的对话（IDE 与交互式 `cursor-agent` 都一样；hooks 只在该对话自己的回合边界触发，不是投递通道），绝不 `--resume` 别人开着的对话、不模拟按键、不用 deeplink。接收端只 resume 自己用 `create-chat` 建、按频道 + 工作目录存在 `chats` 表里的对话；建对话期间收到 stop 就不再起任务；建不出来就失败，不换个对话重跑。不加 `--force`/`--yolo`/`--approve-mcps`/`--sandbox`，更严的 `--mode ask|plan` 只在用户显式传入时用。Windows 只跑 `versions/<最新>/node.exe index.js`，拒绝 `.cmd/.bat/.ps1`（cmd.exe 会重新解析对方可控的正文）；CLI 子进程 `windowsHide` 且**不许 detached**（否则它起的每个控制台子进程都会弹窗），管道身份在实际写帧的句柄上核对。写出无确认 = unknown 不重发；执行中断的任务不重跑。`test/cursor*.test.ts` 守着，改之前先跑变异自检。

19. 飞书和 party 由 shikigami 管理，OCS 只保留兼容转发和保留地址。服务通过 CLI 使用 whoami --json、who 和 dm。

20. 带 --run-id 的托管轮次独立于交互 spawn。唯一认领，未知不重放，只续本地已完成轮次。取消必须验证进程组。 **`ocs spawn`（`src/spawn.ts`，#131，docs/spawn.md）**：终端里只跑 `<ocs> _spawn-run <job id> <ocs home>`，任务正文只在 0600 job 文件里、作为 `--` 之后的一个 argv 元素交给宿主，绝不拼进 shell / AppleScript / cmd.exe 字符串；Windows 只直接起 `.exe`。job 用原子 rename 认领，只跑一次。macOS / Linux 的可见终端里包装进程 execve 成宿主（#149：Rex 不恢复挂在别的程序下面的宿主），改由脱离终端的 `_spawn-watch` 盯；谁来盯靠独占创建 `<id>.watch`，只有一个；exec 前必须复原 SIGPIPE；watcher 不许是宿主的子进程；Rex 重启不算退出，按完整会话 id 认接回来的进程。ocs 只改 Rex 标签名，绝不改会话名。ocs 绝不替新会话回答任何提示（信任文件夹、权限、Codex hooks 审查），不加任何绕过权限的参数，`--mode` 只传用户自己选的。Codex 只认头部带本次 `[ocs-spawn <id>]` 标记的唯一新 rollout。通知上限：每干完一轮最多一条，每停在一个提示上最多一条；通知里的屏幕只读 spawn 自己开的那个面板（继承来的 `REX_BLOCK` / `TMUX_PANE` 不算）。`test/spawn.test.ts` 守着，改之前先跑变异自检。

21. **技能 / 插件 / 扩展只给本机装了的工具写**（`src/skill-targets.ts`，#152）：`ocs skill install`、安装脚本、`ocs doctor [--fix]` 用同一份判断。旧版 ocs 自己留下的文件不算「装了」；新增往某个工具目录写的文件时，同步加进忽略名单。没认出来的工具不建目录、不报缺失，留下的旧文件只列出、从不删。`test/skill-targets.test.ts` 守着。

## 路线（owner 已拍板）

2026-10：AgentParty 停止维护，原定「主仓抽 MIT 的 `packages/cross-session-core`、本仓转为单向 sync 镜像」的路线作废。本仓是唯一正本；跨网络靠虚拟局域网 + `ocs lan`。
