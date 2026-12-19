# Zoo Hub: one view of Roo Code tasks across dev machines

> Renamed from *Roo Hub* to *Zoo Hub* on Dec 14, 2026, ahead of planned Zoo Code support. Names below are the new ones; folders and tunnels that already existed on the test machines keep the old names.

**Status:** Design v3. The transport has been tested across machines and a 24-hour soak test is running. · **Date:** 2026-12-14
**Target Roo Code:** 3.53.7. Checked against source tag v3.53.0 and against the installed 3.53.7 bundle on all three test machines.

**Changes since v2:**
- The transport was tested across machines: two Dev Boxes and one physical corpnet workstation (§8).
- Heartbeat bandwidth was **measured** rather than assumed (§4.4).
- Testing found two more liveness gaps and both are fixed (§5.2).
- OneDrive failed to download files on the physical machine, which rules it out for distributing the extensions too (F18).

---

## 1. Problem and scope

Roo Code runs in desktop VS Code on several machines. Today, finding out whether a task finished, is asking a question or is waiting for approval means opening every VS Code window on every machine. The goal is one view that shows every Roo task everywhere and alerts when one needs attention.

**Machines in scope** (any mix, about 8 to 12 in total):
- Microsoft Dev Boxes. Each has its own private network and blocks inbound connections.
- Physical dev machines on corpnet.
- A laptop on corpnet, or at home over the corpnet VPN. It may also run the hub.

### Goals
- Show every active Roo task, on every machine and VS Code window, with one of these states: **Running · Needs answer · Needs approval · Done · Stuck · Interrupted · Aborted · Offline**.
- Alert (toast plus a status-bar count) when a task changes into a state that needs the user.
- Be reliable: a dead window or machine shows as **Offline**, never as quiet. No inbound ports, no firewall changes, and tenant identity only.

### Non-goals (v1)
Forking Roo. Phone access.

---

## 2. Verified facts

| # | Fact | Source |
|---|---|---|
| F1 | Roo 3.53.7 runs in **desktop** VS Code (`rooveterinaryinc.roo-cline-3.53.7`) on all three test machines. | `%USERPROFILE%\.vscode\extensions` on devbox-a, devbox-b, desk-c |
| F2 | Roo's `activate()` returns an `API` EventEmitter. | `src/extension.ts:420` |
| F3 | The API re-emits per-task events, including `taskInteractive, taskIdle, taskResumable, taskActive, taskCompleted(isSubtask), taskAborted, taskPaused/Unpaused, taskSpawned, message, taskAskResponded`. | `src/extension/api.ts` |
| F4 | Roo groups its asks itself. **Interactive:** `followup, command, tool, use_mcp_server`. **Idle:** `completion_result, api_req_failed, resume_completed_task, mistake_limit_reached, auto_approval_max_req_reached`. **Resumable:** `resume_task`. **Non-blocking:** `command_output`. | `packages/types/src/message.ts`; the same lists appear in the installed bundle |
| F5 | The interactive, idle and resumable events fire after a **2,000 ms debounce**, and only if the ask still exists. Answering an ask emits `taskActive`, then `taskAskResponded`. | `src/core/task/Task.ts`, about lines 1392–1494 |
| F6 | **Gap:** the API only listens to the **sidebar** provider. Tasks in editor-tab panels that the user opens emit nothing. | `api.ts`, `extension.ts:420` |
| F7 | Every task is saved under `%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\tasks\<id>\`. All windows on a machine share this folder. Task folder counts: 6,516 on devbox-a, 8,001 on devbox-b, 1,381 on desk-c. | disk |
| F8 | Each VS Code window is a separate extension host with its own Roo API instance. | VS Code architecture |
| F9 | Each machine has a private address that the others can't reach: devbox-a, devbox-b, desk-c. Windows Firewall blocks inbound traffic on devbox-a. | `Get-NetIPAddress`, `Get-NetFirewallProfile` |
| F10 | The Azure CLI is signed in as the same corporate user in the same tenant on **all three** machines. The Dev Tunnels service accepts its Entra token without a prompt (resource `46da2f7e-b5ef-422a-88d4-2a7f9de6a0b2`). | tested on each machine |
| F11 | Dev Tunnels SDK 1.3.82 installs from the internal npm feed on all machines. The prototype runs on Node 22.23 (devbox-a) and Node 26.13/26.14 (desk-c/devbox-b). | npm, `node -v` |
| F12 | Dev Tunnels limits, reset monthly: **5 GB bandwidth per user**, **10 tunnels per user**, 1,000 connections per port, 1,500 HTTP requests per minute per port. | Microsoft Learn limits page |
| F13 | VS Code's `openTunnel` API is still **proposed** and only available in Insiders, so a reliable extension can't use it. | VS Code docs; microsoft/vscode#310930 |
| F14 | When a beacon process dies, the relay does **not** promptly close the hub's side of the stream. | prototype runs 1–3 |
| F15 | **An idle tunnel session sends no traffic of its own: 0 bytes in 240 s.** The SDK sends no keepalives, so a silently dead path can only be detected by application heartbeats, **on both ends**. | desk-c run with heartbeats turned off |
| F16 | Each heartbeat round trip costs **253.5 bytes** at the SSH level (framing, padding and MAC included; WebSocket and TLS not included), averaged over 238 pings. Connection setup costs about 3.0 KB. | desk-c, SDK session metrics |
| F17 | desk-c's clock is **2.2 s** off devbox-a's. | NTP-style offset taken from heartbeats |
| F18 | **OneDrive Files On-Demand failed on desk-c.** Reading a synced file returned "The cloud operation was unsuccessful", even after pinning it. devbox-a and devbox-b synced the same files within 0–28 s. | desk-c terminal |

---

## 3. Architecture

```
 Any machine (Dev Box / physical corpnet box / laptop)
 ┌──────────────────────────────────────────────────────────────┐
 │ VS Code window 1   VS Code window 2   …                      │
 │  Roo ─events─► Beacon      Roo ─events─► Beacon              │
 │                  │  local named pipe        │                │
 │                  └──────────► UPLINK ◄──────┘   (one elected │
 │                               + Disk Reconciler  per machine)│
 └──────────────────────────────┬───────────────────────────────┘
                                │ outbound only (TLS 443)
                    Microsoft Dev Tunnels relay
                     private tunnel, label "zoohub",
                     owner-only (your Entra identity)
                                │
 ┌──────────── Hub machine (laptop or any box) ─────────────────┐
 │ VS Code + Zoo Hub extension: hosts the tunnel, 127.0.0.1:47110│
 │ tree VM→window→task · status-bar count · toasts · Offline     │
 └───────────────────────────────────────────────────────────────┘
```

| Component | Runs on | Job |
|---|---|---|
| **Roo Beacon** (extension) | Every VS Code window on every machine | Listens to Roo API events (F3), runs the state machine (§4.1) and sends task state to its machine's uplink. |
| **Uplink** (a role inside one beacon per machine) | One per machine, chosen by a lock file | Holds the machine's single Dev Tunnels connection to the hub, relays every window's snapshots, and runs the Disk Reconciler (F6/F7). |
| **Zoo Hub** (extension) | The one machine you look at | Owns and hosts the private tunnel, receives snapshots, shows them, alerts and detects Offline. |

---

## 4. Beacon

### 4.1 State machine (built and unit-tested: `prototype/src/state.js`, 9/9 tests pass on all 3 machines)

| Roo signal | State |
|---|---|
| `taskCreated` / `taskStarted` / `taskActive` / `taskUnpaused` / `taskAskResponded` | Running |
| `taskInteractive` + `followup` | **Needs answer** (with the question text) |
| `taskInteractive` + `command` / `tool` / `use_mcp_server` | **Needs approval** (with the command or tool) |
| `taskIdle` + `completion_result` / `resume_completed_task`, or `taskCompleted` | **Done** |
| `taskIdle` + `api_req_failed` / `mistake_limit_reached` / `auto_approval_max_req_reached` | **Stuck** |
| `taskResumable` (`resume_task`) | Interrupted |
| `taskAborted` | Aborted |
| `taskPaused` | Waiting on a subtask |

Partial (streaming) messages and `command_output` are ignored. `stateSince` changes only on a real transition.

### 4.2 Disk Reconciler (uplink only)
Covers tasks in editor tabs (F6), tasks started before the beacon loaded, and missed events.
- Watches `tasks\*\ui_messages.json`, with a 30 s rescan of files changed in the last 24 h.
- Classifies the last non-partial message the same way as §4.1.
- Reports Running only if the file changed in the last 60 s; otherwise **Unknown**.
- When the API and the disk disagree about the same `taskId`, the API wins.
- Files over 20 MB are flagged rather than parsed.

### 4.3 Identity and clocks
- `machineId` = `vscode.env.machineId`, because host names repeat across your boxes. `machineLabel` comes from a setting and defaults to `COMPUTERNAME`.
- **The hub uses its own clock** for liveness and for ages like "needs approval · 4m". Clocks differ between machines by seconds (F17), so beacon timestamps are only used to order events from the same machine.

### 4.4 One uplink per machine (bandwidth, now measured)
Measured: 253.5 B per heartbeat round trip at the SSH level (F16). The estimate below adds an assumed 52 B of WebSocket and TLS overhead per round trip, counts **both relay legs** (client to relay and relay to host; whether the 5 GB limit counts both is unknown), and adds 200 state changes per window per day.

| Setup (12 machines, 36 windows) | Est. GB/month | Share of 5 GB |
|---|---|---|
| One connection per window, 15 s heartbeat | 3.9 | 79% |
| One connection per window, 30 s heartbeat | 2.0 | 41% |
| **One uplink per machine, 15 s heartbeat (chosen)** | **1.4** | **28%** |
| One uplink per machine, 30 s heartbeat | 0.8 | 15% |

The windows on a machine elect one uplink through `%LOCALAPPDATA%\ZooHub\uplink.lock`, which holds a PID and a heartbeat. If the lock is stale for more than 10 s, another window takes over. The other windows talk to the uplink over a local named pipe. The hub shows the bytes used so far this month.

---

## 5. Transport: Dev Tunnels (decided, cross-machine tested)

### 5.1 Options evaluated

| Option | Verdict | Why |
|---|---|---|
| Direct sockets between machines | Rejected | Private networks and inbound blocking (F9); the laptop at home can't be reached. |
| OneDrive folder | **Rejected** | Throttling is shared with all of your Office traffic, every machine downloads every other machine's files, each overwrite creates a version, and there is no latency guarantee. On desk-c, Files On-Demand didn't work at all (F18). |
| VS Code `openTunnel` API | Rejected | Proposed API, Insiders only (F13). |
| One tunnel per machine | Rejected | 10 tunnels per user (F12). |
| **One private tunnel owned by the hub, with each machine connecting as a client** | **Chosen** | Outbound only, Entra-authenticated and owner-only. Clients use no tunnel quota. Tested from a Dev Box and from a physical corpnet machine. |
| Azure Table Storage | Fallback | Needs a subscription. |

**Tunnel quota note:** the Zoo Hub tunnel belongs to your Microsoft (Entra) identity, while your VS Code tunnels (devbox-a, devbox-b, desk-c) belong to your GitHub identity. Assuming the 10-tunnel limit is counted per sign-in identity (not verified), they don't compete.

### 5.2 How it works (as prototyped)
- **Hub:** finds or creates a tunnel labelled `zoohub` with port 47110 (owner-only), hosts it, and listens on **127.0.0.1:47110**. The tunnel is reused across restarts and only goes away after 30 days without activity.
- **Uplink:**
  - Looks the tunnel up by label and connects with `TunnelRelayTunnelClient`.
  - Local listening is **turned off**, and it opens a direct stream with `connectToForwardedPort`, so no port is opened on any client machine.
  - **Each connect attempt times out after 45 s**, because a frozen host can otherwise hang the SDK indefinitely.
- **Protocol:** newline-delimited JSON with `hello`, then a full `snapshot` on every (re)connect, then a `snapshot` on each change, plus `ping`/`pong`. Because the hub always holds current state, a reconnect loses nothing.
- **Liveness, on both ends (F14, F15):**
  - Uplinks send a heartbeat every 15 s.
  - The **hub** marks a machine Offline after 45 s without a heartbeat and closes that stream.
  - The **uplink** reconnects when 3 heartbeat intervals pass without a pong.
  - Only the newest stream from a beacon can change its state, so a half-open old stream can neither revive nor kill it.
- **Reconnect:** backoff from 1 s up to 30 s. If the SDK re-establishes the session, the stream is reopened at once.

### 5.3 Authentication
- **Primary (tested on 3 machines):** an Azure CLI token for the Dev Tunnels resource. It's silent and cached until 5 minutes before expiry. Running `az` adds 5–12 s to a cold start; in the extension, VS Code's built-in Microsoft sign-in should remove that delay (to be tested).
- **Requirement:** `az login` once on each machine. It's already done on devbox-a, devbox-b and desk-c; not yet checked on the laptop.
- No tokens are written to disk by Zoo Hub.

---

## 6. Hub UI
- **Activity-bar view:** machine → window/workspace → task → subtasks, each with a state icon and age.
- **Status bar:** a count of Needs answer + Needs approval + Stuck.
- **Toasts** on changes into Needs answer, Needs approval, Stuck, Done or Offline. Mutes per machine and per state; no repeats.
- **Task detail:** the question or the command/tool awaiting approval, the completion summary, cost, timestamps, and whether the state came from the API or from disk.
- **Offline:** shown greyed with "offline since …"; the last known task states stay visible, marked unverified.
- **Jump to machine:** a configurable RDP or Windows App action for each machine.
- **One hub at a time.** When the hub sleeps, uplinks back off and send their state again on reconnect.

---

## 7. Reliability and failure modes

| Failure | Behaviour | Evidence |
|---|---|---|
| A beacon dies on a remote machine | Offline after 30–45 s (15 s heartbeat, 45 s timeout) | **Measured 35.2 s**, devbox-b (Dev Box) → hub on devbox-a |
| The hub restarts | Uplinks reconnect and replay their state | **Measured**, 2 runs: back 4–8 s after the hub is hosting, 9–13 s after it was killed |
| A path dies silently (half-open) | The hub closes the stream at 45 s; the uplink reconnects after 3 missed pongs | Code in place; **not yet tested with a real network cut** |
| A connect hangs | Abandoned after 45 s, then retried with backoff | Code in place; not yet triggered |
| A machine sleeps or the VPN drops | Hub shows Offline at the timeout; uplink backs off to at most 30 s and replays on return | By design; the soak test may catch it |
| Roo API changes on upgrade | Falls back to disk only and warns in the hub | By design |
| Azure CLI signed out | The uplink shows "sign-in needed" and the hub shows the machine Offline | By design |
| Bandwidth | About 28% of the monthly limit at fleet scale | Estimate from **measured** per-heartbeat bytes |

---

## 8. Prototype results

Code: `prototype/` (Node, Dev Tunnels SDK 1.3.82). The hub ran on **devbox-a** (Dev Box). Beacons ran on **devbox-b** (Dev Box) and **desk-c** (physical workstation on corpnet). All traffic went through the US West 2 relay.

### 8.1 Measured, cross-machine (2026-12-14 UTC)
| Metric | devbox-b (Dev Box) | desk-c (physical, corpnet) |
|---|---|---|
| Sign-in | Azure CLI, silent | Azure CLI, silent |
| Cold connect (token + lookup + connect) | 6.7–12.1 s | 5.3–10.9 s |
| Heartbeat round trip, p50 / p95 | 167–172 / 172–179 ms | 66 / 80–84 ms |
| Approximate one-way state delivery | about 82–87 ms | about half the round trip (one-way estimates are noisy because of clock offset) |
| Killed → hub shows Offline | **35.2 s** | — |
| Hub restart → back online (after hub hosting) | 7.4 s, 8.0 s | 4.1 s, 5.2 s |
| SSH bytes per heartbeat round trip | — | **253.5 B** (238 pings) |
| Idle session traffic without heartbeats | — | **0 B in 240 s** |

Same machine (devbox-a only): round trip 15–22 ms, state delivery 8–18 ms.

### 8.2 Issues found and fixed
1. (Run 1) A dead beacon was never shown as Offline. **Fix:** heartbeat timeout at the hub.
2. (Run 1) Reconnecting after a hub restart waited about 8 s for the dead stream. **Fix:** reopen the stream when the session is re-established.
3. (Run 3) The SDK sends no idle traffic (F15), so a silently dead path would never be noticed by the uplink. **Fix:** the uplink checks for missing pongs; the hub tracks which stream is current and closes timed-out streams.
4. (Run 3) An SDK connect could hang without limit. **Fix:** 45 s timeout on each attempt.
5. (Run 3) Node 26 warned about the way the `az` command was launched (DEP0190). **Fix:** run `az` as a single fixed command string.

### 8.3 In progress: 24-hour soak test
- The hub (devbox-a) and both beacons (devbox-b, desk-c) run with a 15 s heartbeat. Each one stops itself after 24 h, around **5:16–5:18 PM PST on Dec 14**.
- What it tests: Entra token refresh (about 24 cycles), the tunnel's 24 h access-token expiry, overnight network blips, and Dev Box auto-hibernate if a schedule is configured.
- Logs:
  - `C:\git\roo-hub-proto\soak-hub2.log` (devbox-a)
  - `%USERPROFILE%\roo-hub-proto\soak-devbox-b.log` (devbox-b)
  - `%USERPROFILE%\roo-hub-proto\soak-desk-c.log` (desk-c)

### 8.4 Still to test
1. The laptop over the corpnet VPN, as a beacon and as the hub.
2. A real network cut or sleep (half-open path).
3. Uplink election and the named-pipe connection with 3 VS Code windows.
4. Real Roo tasks: followup, approval, completion, API failure, editor-tab task, reload (Interrupted).
5. VS Code's built-in Microsoft sign-in instead of the Azure CLI.

---

## 9. Answering and approving from the hub
- From any hub window (host or viewer), the user can answer a pending follow-up question, or approve or reject a
  pending command, tool or MCP request, in an answer panel. The panel has an always-visible text box, the suggested
  answers, and **Approve** and **Reject**. Sidebar and editor-tab tasks work alike: Roo's `answerAsk` takes a task ID.
- Each task report carries `ask` (the Roo ask type) and `askTs` (the `ts` of the pending ask message), which names the
  exact ask instance.
- An `answer` message travels viewer → host → machine uplink → owning window; the `answerResult` (`delivered`,
  `refused` or `failed`) comes back the same way. Protocol schema is 5.
- The owning window refuses unless the same ask (`askTs` and type) is still pending, live from Roo's API, and not
  already answered from another hub window. The requester gives up after 30 s (`ANSWER_DELIVERY_TIMEOUT_MS`); an
  answer too large for one relay line is not sent.
- Tasks shown only from saved files, stale or API-silent windows, offline machines and a disconnected hub are not
  answerable; the panel shows why. Tool and MCP approvals show only a summary of the request.

## 10. Security and compliance
- Outbound TLS only, with no inbound ports or firewall changes. Tested on Dev Boxes and a physical corpnet machine.
- The tunnel is **owner-only** (your Entra identity) with no anonymous access. The hub listens on 127.0.0.1 only.
- Payloads send commands, follow-up questions with suggested answers, and folder paths whole over the owner-only
  relay. Titles and other details stay truncated (120/300 characters). Roo's API keys are never read.
- **Distribution:** build a `.vsix` and install it from an ADO repo or file share. Don't use OneDrive (F18).

## 11. Open questions and risks
1. The results of the 24 h soak test (§8.3).
2. Whether the 5 GB limit counts both relay legs (the estimate assumes it does).
3. The laptop over VPN, untested.
4. Roo 3.53.7 has no source tag. Re-verify the event set on each Roo upgrade (the beacon logs the Roo version).
5. Dev Box auto-hibernate: a hibernating box should correctly show as Offline. Confirm how this looks in the UI.

## 12. Delivery plan
| Step | Output | State |
|---|---|---|
| 1 | State machine and tests | Done |
| 2 | Dev Tunnels transport, heartbeat and reconnect | Done (cross-machine tested) |
| 3 | Cross-machine latency and bandwidth measurement | Done; soak test running |
| 4 | Beacon extension: Roo API, uplink election, named pipe | Next |
| 5 | Hub extension: tree, status bar, toasts, Offline | |
| 6 | Disk Reconciler | |
| 7 | Real-Roo validation, laptop over VPN, `.vsix` install script | |


## 13. Extension v0.1.0: built, deployed, first results (Sun Dec 13, 6:30 PM PST)

### 13.1 What was built (this repository)
One VS Code extension ("Zoo Hub") with two roles:

- **Every VS Code window with Roo Code:** subscribes to Roo's exported API events and keeps a per-window task list. One window per machine holds the single hub connection (first window to listen on a per-user named pipe); the other windows send their tasks through it, and another window takes over when it closes.
- **Saved-file fallback (uplink window only):** watches Roo's task folder (`%APPDATA%\Code\User\globalStorage\rooveterinaryinc.roo-cline\tasks`, recursive file watcher plus a 10-minute full rescan). It reports tasks that no window reports live: tasks in Roo editor tabs, and windows that have not loaded Zoo Hub yet. The state comes from Roo's own records (v3.53 source):
  - history `status` (active/completed/delegated) and `awaitingChildId`
  - `isAnswered` on asks, which is set when an ask is answered or auto-approved
  - `finishTask`/`newTask` tool asks
  - an unanswered approval request counts as "needs approval" only after a 30 s grace period, because it may still be auto-approved
- **Hub (one computer):** enabled by the flag file `%LOCALAPPDATA%\ZooHub\hub.enabled` or by the command *Zoo Hub: Show all machines on this computer*. It does the following:
  - hosts the private dev tunnel (label `zoohub-ext`, port 47116)
  - shows a tree view: machine → folder → task → subtasks
  - shows the attention count in the status bar and on the activity-bar badge
  - raises toasts

  Other windows on the hub computer show the same state. If the hosting window closes, another window takes over.

  A hosting computer leaves an empty `hub-owner` file in `%LOCALAPPDATA%\ZooHub`. If the relay connection then
  times out because a crashed hub left a stale endpoint, only a computer with that file removes the endpoints and
  hosts. *Take over the hub* works from any non-hosting state and also removes leftover endpoints. Two displacements
  by another host within 5 minutes stop automatic recovery (state `conflict`) until the user takes over.
- **Machine identity:** a random id kept in `%LOCALAPPDATA%\ZooHub\machine-id`, combined with the host name. The label is the machine's VS Code tunnel name (devbox-b, desk-c, devbox-a), falling back to the host name.
- **Scripts:**
  - `scripts/install.ps1` checks every file against `MANIFEST.txt` (SHA-256), installs dependencies, packages the extension, installs it into desktop VS Code (not the tunnel's remote CLI), and takes optional `-Hub` and `-NewWindow` switches.
  - `scripts/status.ps1` prints what every window on the machine reports.

### 13.2 Tests
The suite has 10 Node tests: task state machine, hub model, notifications, saved-file reader, and tree. It also has an end-to-end test with three windows on one machine plus a second machine. That test covers:
- one hub connection per machine
- uplink takeover with no false offline
- offline detection
- viewer failover when the hosting window closes
- full `activate()` with a fake Roo API

The suite passed 10/10 on two consecutive full runs after the last change; the earlier 7-test suite passed on four runs.

### 13.3 Deployment

| Machine | How the files got there | Dependencies / package | Result |
|---|---|---|---|
| devbox-a (hub) | OneDrive sync (0–63 s) | 24 s / 46 s (first build) | Hub hosting the tunnel; the tree shows 3 of 3 machines online |
| devbox-b | OneDrive sync (already complete) | 21 s / 69 s | Existing window *project-1* loaded Zoo Hub **without a reload** and holds the uplink through the tunnel |
| desk-c (physical, corpnet) | Brotli bundle typed into the terminal (24.5 KB, 9 chunks, per-chunk SHA-256): OneDrive downloads fail on this machine | 9 s / 30 s | Existing window *project-2* loaded Zoo Hub **without a reload**; tunnel RTT 20 ms |

### 13.4 Findings from real data
- **Bug found and fixed:** the first version showed 13 finished Roo subtasks on devbox-a as "needs approval". Each finished subtask ends with an auto-approved `finishTask` tool ask. After the switch to Roo's own records (13.1), all 14 subtasks show Done and the parent shows Done. A new task started meanwhile ("there are new models…") shows *Waiting on subtask*.
- **Activation without reload is inconsistent:** running windows on devbox-b and desk-c picked up the CLI-installed extension; on devbox-a, the window running the Roo-Code tasks did not report live (cause not established). Its tasks appear through the saved-file fallback; reloading that window when it is idle switches it to live events.
- **Partial-sync hazard:** one build on devbox-a was made from a half-synced folder, missing `disk.js`, so the extension failed to load. `install.ps1` now refuses to build unless every file matches `MANIFEST.txt`.
- **Distribution:** OneDrive Files On-Demand downloads fail on desk-c ("The cloud operation was unsuccessful"). Graph with the Azure CLI token returns `itemNotFound` for the user's drive. For 8–12 machines, distribute through a git repository or a file share instead.

### 13.5 24-hour test (prototype, label `zoohub`, port 47110): status at 71 minutes (6:29 PM)

| Machine | Offline events | Pings answered | RTT p50 / p95 / max |
|---|---|---|---|
| devbox-b | 0 | 285 / 285 | 212 / 227 / 317 ms |
| desk-c | 1 (5:21 PM: no heartbeat for 46 s, 3 min after the hub started; back online 1.5 s after being marked offline) | 285 / 287 | 63 / 86 / 118 ms |

There have been no drops in the 68 minutes since. The test ends on its own at 5:18 PM on Mon Dec 14; then the logs are read for token renewals, drops and bandwidth.

### 13.6 Still open
- Laptop over the corpnet VPN (needs its tunnel name).
- A real Roo question or approval seen through live API events in a reloaded window (so far simulated, plus saved files).
- Sign-in through the VS Code Microsoft account instead of the Azure CLI (untested).
- Sleep/resume and network-cut behaviour.
- A distribution path for all machines (git repo or share).
- Cause of the 46 s desk-c gap.
