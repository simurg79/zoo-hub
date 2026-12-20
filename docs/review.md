# Zoo Hub: design and implementation review

> Renamed from *Roo Hub* to *Zoo Hub* on Dec 14, 2026, ahead of planned Zoo Code support. Names below are the new ones; folders and tunnels that already existed on the test machines keep the old names.

**Date:** Sunday, Dec 13, 2026, 10 PM PST · **Scope:** design v3 including §13 ([design.md](design.md)), and the extension v0.1.0 source as deployed tonight (this repository: 13 modules, scripts, tests) · **Checked against:** Roo Code source tag v3.53.0 (`packages/types/src/events.ts`, `packages/types/src/message.ts`, `src/extension/api.ts`, and Roo's own delegation tests in `src/__tests__/`) · **No code or machines were changed for this review.**

Line references like `hub.js:41` point to `src/`. Section numbers refer to design v3, available in the repository history of `docs/design.md`.

## Summary: the holes that matter most

1. **R1. Subtask delegation will show wrongly once a window reports live.** In Roo 3.53, the parent is closed with an abort when it hands off to a subtask, and the "delegated" event is never passed to API listeners. The parent will show **Aborted** instead of *Waiting on subtask*, and every finished subtask will raise a **Done** pop-up. Your gate workflow shows correctly today only because that window reports through the saved files. **Don't reload the Roo-Code window on devbox-a to "switch it to live events" until this is fixed** (this reverses my earlier advice).
2. **R2. Pop-up alerts appear in only one window, chosen arbitrarily.** On devbox-a a browser (tunnel) session has already become that window.
3. **R3. The hub forgets everything when its window restarts.** Machines that are down at that moment disappear instead of showing as Offline.
4. **R4. Offline alerts fire on any stall of 45 s or more.** That includes the hub computer's own sleep or network drop, which would mark every machine offline at once. One such 46 s stall was already seen on desk-c.
5. **R5. There is no way to roll the extension out to the other machines or update it.** Every machine builds from source, and desk-c needed the files typed in by hand.
6. **R7, R8. Traffic from the saved-file path and the size of the hub's state message aren't bounded.** At fleet scale, one can exceed the monthly bandwidth limit and the other the 1 MiB message cap.

**Severity:** **High** means the hub shows wrong or missing information you would act on, or the issue blocks rollout. **Medium** means wrong in specific situations, a security exposure, or a scale limit. **Low** means an edge case, noise or cleanup.

---

## High

### R1. Delegated subtasks are misreported on the live path
- **What:** Zoo Hub expects `taskDelegated` / `taskPaused` / `taskSpawned` to mark a parent as *Waiting on subtask* and to link children to parents (`roo.js:76–79`, `state.js:89`). It treats `taskAborted` as **Aborted** (`state.js:94–97`). It suppresses *Done* pop-ups only for tasks with a known parent (`notify.js:26`), and it ignores the `isSubtask` flag that `taskCompleted` carries (`roo.js:82–83`).
- **Evidence (Roo v3.53.0):**
  - `provider-delegation.spec.ts`: delegation first closes the parent with `removeClineFromStack()`, then creates the child, and emits `TaskDelegated` **on the provider**.
  - `removeClineFromStack-delegation.spec.ts`: closing a task calls `abortTask(true)`. Roo's API re-emits a task's own `taskAborted`, so Zoo Hub should see an abort for the parent (inferred; confirm with a live delegation).
  - `api.ts` `registerListeners`: only events emitted by Task objects are re-emitted to API listeners, so a provider-level `TaskDelegated` never reaches Zoo Hub. The same function passes `{ isSubtask }` as the 4th argument of `taskCompleted`.
- **Impact:**
  - While a subtask runs, the parent shows **Aborted** (grey, no attention) instead of *Waiting on subtask*.
  - Every finished subtask raises a *Done* pop-up: 14 for tonight's gate workflow.
  - Parents and children aren't nested.
  - A task a live window knows about is hidden from the saved-file view (R9), so the correct saved-file state is suppressed too.
  - Not yet observed live: tonight's delegation came only through saved files, which showed it correctly.
- **Direction:**
  - Use `isSubtask` from `taskCompleted`.
  - On `taskAborted` and `taskCreated`, read that task's `history_item.json`, and map `status: delegated` / `awaitingChildId` to *Waiting on subtask*, taking `parentTaskId` from the same file.
  - Add a recorded real delegation sequence to the tests.

### R2. Pop-up alerts go to one arbitrary window
- **What:** only the window that *hosts* the hub shows pop-ups (`extension.js:90`). The host is whichever window first binds 127.0.0.1:47116 (`hub.js:26–37`). The hub flag lives in `%LOCALAPPDATA%`, so remote extension hosts on the hub computer, such as a vscode.dev tunnel session, also run the hub role and can become the host. Every other window is a *viewer*: list and counts, no pop-ups.
- **Evidence:** at about 6:08 PM, a browser (tunnel) session on devbox-a was the host and the desktop window was a viewer (per-window status files).
- **Impact:** alerts can go to a browser tab, or to a window you aren't looking at. Opening the hub in a browser from another computer never shows alerts. This undermines the main goal ("alert when a task needs me").
- **Direction:** show pop-ups in every hub window. The host can forward its notification plan to viewers, deduplicated by key in each window. Prefer a local window as the host.

### R3. The hub forgets everything when it restarts
- **What:** the hub's state lives only in memory (`hub.js:41`), and machines exist only after they connect (`model.js:57–64`).
- **Impact:** after a VS Code restart, a reload of the hub window, or a host takeover:
  - Machines that are **down at that moment don't appear at all**, rather than showing as Offline.
  - Tasks that finished while the hub was down never raise *Done*. First-seen tasks are treated as "initial" (`notify.js:23, 26`).
  - Every machine with pending questions raises its summary pop-up again (`notify.js:30–32`).

  This contradicts two statements in the design: "a dead machine shows as Offline, never as quiet" (§1) and "a reconnect loses nothing" (§5.2). The latter is true for uplink reconnects but not for hub restarts.
- **Direction:**
  - Persist the known machines (id, label, last seen) and their last task states on the hub computer.
  - Show restored machines as Offline until they reconnect.
  - Compare restored states with the first snapshot after reconnect to raise the alerts that were missed.

### R4. Offline alerts fire on short stalls and on hub-side outages
- **What:** the thresholds line up badly:
  - The hub marks a machine offline after 45 s without a heartbeat (`extension.js:63`, `model.js:98–110`).
  - The uplink starts reconnecting only after 3 × 15 s without a reply (`uplink.js:117–120`), which is checked every 15 s, so it starts at 45–60 s. A cold reconnect then takes 5–12 s (§8.1).
  - The 30 s grace applies only to connections that closed cleanly (`model.js:103`).
  - The sweep keeps running when the hub's own tunnel is down, and when the hub computer wakes from sleep (`hub.js:44–52`).
- **Evidence:** desk-c in the 24-hour test, which uses the same thresholds: one gap of 46 s with no heartbeat, back online 1.5 s after being marked offline, cause unknown.
- **Impact:** any stall of 45 s or more raises an "offline" pop-up, even though the machine recovers on its own. If the hub computer sleeps, loses VPN, or its tunnel drops for more than 45 s, **every** machine is marked offline, each with its own pop-up. Across 12 machines this will be frequent noise.
- **Direction:**
  - Separate *late* from *offline*: alert only after a reconnect has also failed, for example at 2–3 minutes.
  - Suppress per-machine alerts, and show one "hub disconnected" item, while the hub's tunnel isn't hosting or right after a clock jump.
  - Find the cause of the desk-c gap from the 24-hour logs.

### R5. No way to roll out or update the extension
- **What:**
  - `install.ps1` builds from source on each machine (`install.ps1:37–47`).
  - There is no published, versioned package and no update path.
  - Getting files to a machine depended on OneDrive, which fails on desk-c (F18). desk-c needed a bundle typed into the terminal.
- **Impact:** blocks adding the other 5–9 machines and the laptop. Versions will drift. Combined with R13, every update means reloading every window on every machine.
- **Direction:** build once, publish a versioned `.vsix` with a checksum to a git repo or file share, and use one install/update command per machine. See R15 for reproducibility.

---

## Medium

### R6. Saved-file path: an approved command that prints nothing looks like "Needs approval" (likely)
- **What:** for a `command` ask on the saved-file path, Zoo Hub reports *Running* only if the ask is marked `isAnswered` or a `command_output` ask follows it. Otherwise it reports *Needs approval* after a 30 s grace period (`state.js:173–180`).
- **Evidence:**
  - `isAnswered` is a real message field (`message.ts`).
  - Real data on devbox-a shows an answered **tool** ask (`updateTodoList`) with `isAnswered: true`.
  - Whether **command** asks get `isAnswered` isn't confirmed; it's set in `Task.ts`, which was not re-read for this review.
- **Impact:** if command asks aren't marked, then any approved command that runs silently for more than 30 s shows *Needs approval* and raises a pop-up, until its first output or the next model call. Examples: a build with buffered output, a long download, a `sleep`. This affects only tasks seen through saved files: Roo editor tabs, and windows without Zoo Hub loaded.
- **Direction:** confirm in `Task.ts`. If commands aren't marked, show them as uncertain without a pop-up, or use a much longer grace period for `command`.

### R7. Saved-file path: every write resends a whole folder's tasks, and re-parses the whole file
- **What:**
  - Change detection includes `lastActivityAt` (the file time) and the last message time. So every write by Roo to an active task's `ui_messages.json` produces a "change" (`disk.js:105–113`), after a 1.5 s debounce (`disk.js:43`).
  - Each change resends the **entire folder group** to the hub (`uplink.js:221–239`).
  - Each change also re-parses the **entire** `ui_messages.json`, up to 20 MB (`disk.js:102`), inside the uplink window's extension host, which is also running Roo.
- **Measured with Zoo Hub's own serializer:**

  | Item | Size |
  |---|---|
  | One task | 289–676 B |
  | A 22-task folder group, like Roo-Code on devbox-a | 6.5–15 KB per resend |
- **Estimate (assumes 12 machines, one busy saved-file folder each, 8 h/day, 22 days/month):**

  | Resend rate per busy folder | One relay leg | Both legs | With heartbeats (1.4 GB, §4.4) |
  |---|---|---|---|
  | Every 60 s | 0.83 GB/month | 1.65 GB/month | 3.05 GB = 61% of the 5 GB limit |
  | Every 15 s | 3.31 GB/month | 6.62 GB/month | 8.02 GB = **160%** of the 5 GB limit |

  How often Roo writes the file hasn't been measured. The design promised a byte counter on the hub (§4.4); it wasn't built.
- **Direction:**
  - Send only the tasks that changed, and drop `lastActivityAt` from change detection.
  - Throttle each folder, for example to one update per 10 s.
  - Read only the end of the file.
  - Add the byte counter.

### R8. The hub's state message can exceed the 1 MiB line cap
- **What:** every line is capped at 1 MiB (`protocol.js:9, 32`). The hub sends viewers its **whole** state on every change (`hub.js:104, 175`).
- **Measured:** the cap is crossed at about **1,550 tasks** with full-length titles and details, or 3,630 with short ones; that's about 130 tasks per machine across 12 machines. Zoo Hub's own limits allow up to 1,500 tasks per machine (30 windows × 50).
- **Impact:** once the cap is crossed, a viewer drops the connection and retries every 0.3–1.8 s (`hub.js:154–160`), receiving the same oversized message each time. The hub view then stays empty in every viewer window.
- **Direction:** send deltas or compress; raise the cap for local viewers; cap the tasks shown per machine.

### R9. A live window hides the saved-file view, and a changed or silent Roo API isn't detected
- **What:**
  - Any task a live window reports is removed from the saved-file view (`uplink.js:223–225`).
  - Zoo Hub checks only that Roo's API has an `on` method (`roo.js:46`).
  - The design's promise "Roo API changes → falls back to disk only and warns" (§7) isn't implemented.
  - The saved-file path depends on undocumented Roo internals: file layout, `status`, `awaitingChildId`, `isAnswered`, and the tool names `finishTask`/`newTask`. Nothing compares the Roo version with the versions tested.
- **Impact:** wrong live state (R1) or frozen live state wins over correct saved-file state. A frozen live state could come from a Roo update that renames events, or from a Roo extension host that stops emitting. Any Roo release can silently change the saved-file semantics.
- **Direction:** when live and saved-file states disagree, prefer the saved file for delegation and completion. Flag windows whose Roo API has been silent while the task files keep changing. Warn on untested Roo versions.

### R10. Two hubs aren't prevented, and duplicate tunnels are possible
- **What:**
  - Enabling the hub only writes a local flag (`extension.js:136–141`). Nothing checks whether another computer already hosts.
  - `findTunnel` takes the first tunnel with the label, and `ensureHubTunnel` creates one if none is found (`tunnel.js:81–101`). Two hubs starting at the same time can create two tunnels with the same label.
- **Impact (untested):** if the hub is also enabled on the laptop, both hubs host the same tunnel and probably displace each other, with machines split between them. With duplicate tunnels, hubs and machines can pick different ones.
- **Direction:** keep a hub lease in the tunnel itself (a label or tag holding the owner and a heartbeat). Refuse to host, or take over explicitly, when the lease belongs to another computer. Pick tunnels deterministically.

### R11. Failures on non-hub machines are invisible
- **What:** machines without the hub have no Zoo Hub UI at all (`extension.js:81–88`). Sign-in errors are only recorded in the status command and the log (`tunnel.js:54–68`). The design's "uplink shows *sign-in needed*" (§7) isn't built.
- **Impact:** if an `az` login expires, Conditional Access asks you to sign in again, Roo is missing, or the tunnel isn't found, nothing tells you on that machine. The hub shows the machine as offline only if it has seen it since its last restart (R3).
- **Direction:** add a small status-bar item on every machine (connected, waiting, sign-in needed). Send a "sign-in needed" state to the hub when it can still be reached.

### R12. The hub's local port has no authentication
- **What:** anything on the hub computer can connect to 127.0.0.1:47116 and say `hello` as a viewer or an uplink (`hub.js:96–129`). The tunnel is owner-only, but it forwards into this same port.
- **Impact:** any local process, or any user on a shared machine, can:
  - read every task title, question, pending command line and folder path from all machines
  - add fake machines and tasks, which raise pop-ups
  - remove machines

  Exposure is small on a single-user Dev Box and real on a shared machine. The same applies, in a weaker form, to the per-machine named pipe, whose name another local user could create first (`uplink.js:150–160`).
- **Direction:** use a per-user secret file readable only by you and checked in `hello`, or named pipes restricted to your account.

### R13. Loading and updating need window reloads, and there's no protocol version check
- **What:**
  - Observed: on devbox-a, the window running the Roo-Code tasks didn't load the CLI-installed extension. The cause isn't established.
  - `SCHEMA` is sent in `hello` (`protocol.js:5`) but the hub never checks it (`hub.js:103–116`).
- **Impact:** each install or upgrade can mean reloading every window on every machine, and a reload interrupts running Roo tasks. Mixed versions will talk to each other with no compatibility check.
- **Direction:** check the schema version and reject or degrade explicitly. Make the update flow tell you which windows still run an old version.

### R14. Alerts only reach you inside VS Code (design gap)
- **What:** the only alert channel is a VS Code pop-up, and only in one window (R2). There's nothing at OS level and no Teams or mail message.
- **Impact:** tasks run for hours. If VS Code on the hub computer isn't in front of you, or you're away from that computer, a question can wait unnoticed, which is the original problem.
- **Direction:** add a Windows notification from the hub, or a Teams/mail message for "needs you" after N minutes.

### R15. Builds aren't reproducible, and the install has no preflight
- **What:**
  - No lockfile is shipped, so `npm install` resolves transitive versions separately on each machine (`install.ps1:38`).
  - `vsce` is downloaded at build time (`install.ps1:39`).
  - Nothing checks that `az` is installed and signed in, that Roo is present, or which VS Code version is installed.
  - The script installs only into desktop VS Code (`install.ps1:40–47`). On devbox-a the tunnel server also has Zoo Hub, but that was installed by hand, so deployments differ.
- **Direction:** ship `package-lock.json`, build once (R5), add preflight checks, and decide whether tunnel servers should run Zoo Hub at all (see R2).

---

## Low

| ID | Finding | Evidence |
|---|---|---|
| L1 | A frozen (not closed) VS Code window keeps its last state indefinitely while its machine shows online. Member windows have no liveness check. | `uplink.js:241–254` |
| L2 | The "needs you" count drops when a machine goes offline, even if a question was pending there. | `tree.js:99` |
| L3 | A question or approval that auto-resolves (Roo auto-approve timers) still raises a pop-up after Roo's 2 s debounce, and pop-ups can't be withdrawn. | `state.js:81–84` |
| L4 | Saved-file path: long silent work shows *Unknown* after 10 min, and a window closed mid-task shows *Running* for up to 10 min. | `state.js:171–172`, `disk.js:10` |
| L5 | Live path: a hung model request shows *Running* indefinitely. There's no inactivity indicator. | `state.js:85–88` |
| L6 | During a long hub outage, machines keep retrying every 30–60 s forever, with 2 tunnel-management calls per attempt. | `uplink.js:63`, `tunnel.js:81–86` |
| L7 | The hub doesn't know each machine's heartbeat interval, so a different `heartbeatSeconds` on a machine causes false offlines. | `extension.js:62–63` |
| L8 | Settings are read once at startup. A mismatched `hubPort`/`tunnelLabel` fails silently. | `extension.js:60–63` |
| L9 | Every non-uplink window runs `az` every 45 min to keep a token warm. | `uplink.js:187–193` |
| L10 | If another app uses port 47116: the hub becomes a viewer of nothing ("Starting the hub…" forever), and machines skip the direct path for 5 min. | `hub.js:30–32`, `uplink.js:112–116` |
| L11 | The 30-window limit per machine includes saved-file folder groups. Extra folders are dropped silently. | `model.js:5, 87` |
| L12 | Each process stops writing its log file silently after 5 MB. | `log.js:32` |
| L13 | Machine renames are stored per VS Code instance: a browser session and the desktop window show different names, and renames are lost if the hub moves. | `extension.js:80, 148–157` |
| L14 | Empty windows add "(no folder) · 0 tasks" nodes to the tree. | `tree.js:49, 74` |
| L15 | The Roo setting name `roo-cline.customStoragePath` is assumed, not verified. | `roo.js:22` |
| L16 | VS Code Insiders, and possibly other VS Code profiles, keep separate Roo storage. The saved-file reader scans only the uplink window's storage. | `roo.js:20–26` |
| L17 | Roo in WSL, SSH or container windows gets its own machine id, pipe and sign-in (no `%LOCALAPPDATA%`), so it would appear as a separate machine or fail to sign in. Untested. | `log.js:6–9`, `protocol.js:18–21` |
| L18 | Pending **command lines**, which can contain secrets, travel through the relay and appear on the hub. The design (§10) lists only titles and questions. | `state.js:39–53` |
| L19 | The task-stack logic assumes stacked tasks. Roo 3.53 keeps one task open per sidebar (Roo's `single-open-invariant` tests), so that code is now dead but harmless. | `roo.js:53–56, 118–120` |
| L20 | Leftovers to clean up: the prototype tunnel `roohub` (counts toward the 10-tunnel limit), the 24-hour test processes (they stop on their own Mon ~5:18 PM), `C:\git\roo-src` and `C:\git\roo-hub-proto` on devbox-a, the prototype folders and %TEMP% zips on devbox-b and desk-c. | |

---

## Where the design document and the code disagree

| Design § | Design says | Code does |
|---|---|---|
| §3, §5.2 | Tunnel label `zoohub`, port 47110 | `zoohub-ext`, 47116. The prototype still uses zoohub/47110. |
| §4.2 | Rescan every 30 s; *Running* only if the file changed in the last 60 s; "API wins" when both report a task | File watcher, 5 s re-check and 10-min full scan; a 10-min running window; a live task is removed from the saved-file view entirely (R9) |
| §4.3 | `machineId` = `vscode.env.machineId`; label = `COMPUTERNAME` | Random id in `%LOCALAPPDATA%\ZooHub\machine-id` plus the host name; label = VS Code tunnel name, else host name |
| §4.4 | Election through `uplink.lock` (PID plus heartbeat, 10 s stale); hub shows bytes used this month | Election by named-pipe ownership; no byte counter |
| §5.1 | Azure Table Storage as a fallback | Not built: no fallback if Dev Tunnels is unavailable |
| §5.3 | VS Code sign-in should remove the `az` delay | `az` is tried first; VS Code sign-in is only a silent fallback, untested |
| §6 | Mutes per machine and state; the source shown per task; a "Jump to machine" RDP/Windows App action; one hub at a time | None of these; the source is shown per folder group only |
| §7 | Roo API change → disk only plus a warning; a signed-out uplink shows "sign-in needed" | Neither (R9, R11) |
| §1 | A dead *window* shows Offline | Only machines go offline; a frozen window keeps its last state (L1) |
| §10 | Payloads contain truncated titles and questions | Also pending command lines and folder paths (L18) |
| §12 | Steps 4–6 marked "Next" or blank | Built (§13); the plan table wasn't updated |

---

## Test gaps
- All automated tests run on Linux in a sandbox. The Windows-only paths ran only in tonight's live install: named pipes, recursive file watching on Windows, and `az.cmd` launched through the shell.
- `tunnel.js` has no tests: hosting, client connect, token renewal, the 60 s host watchdog, duplicate labels.
- The fake Roo API emits hand-written event sequences. There are no **recorded real sequences**: delegation, auto-approval, editor-tab task, reload then resume, switching tasks. A recorded delegation sequence would have caught R1.
- Not covered:
  - two hubs
  - hub restart and state loss
  - pop-ups in viewer windows
  - oversized state messages
  - clock-offset handling
  - hub-side outage and sleep
- The end-to-end test uses a 200 ms heartbeat and a 1.5 s offline limit, so the production threshold interaction (R4) is never exercised.
- The 24-hour test runs the **prototype**, not the extension. The extension's watchdog, election and saved-file reader have about 4 hours of runtime.

## Not yet tested
- The laptop over the corpnet VPN, as a machine and as the hub
- Sleep/resume and real network cuts, on machines and on the hub
- Dev Box hibernate and auto-stop
- Sign-in through the VS Code Microsoft account instead of `az`
- A long run of the extension itself (token renewal, host watchdog)
- A real question or approval through live events (so far only simulated)
- Roo in WSL/SSH/container windows; VS Code Insiders; VS Code profiles
- The cause of the 46 s desk-c gap

## Checked and consistent with Roo v3.53.0
- The event arguments Zoo Hub uses match `events.ts` and `api.ts`:
  - `taskCompleted(taskId, tokenUsage, toolUsage, {isSubtask})`
  - `taskSpawned` and `taskDelegated` take (parent, child)
  - `message({taskId, action, message})`
  - `taskModeSwitched(taskId, mode)`
  - `taskTokenUsageUpdated(taskId, tokenUsage, toolUsage)`
  - `tokenUsage.totalCost` exists
- The ask groups (interactive, idle, resumable, non-blocking) match `message.ts` exactly, and `isAnswered` is a real message field.
- Editor-tab tasks are not reported through the API: `registerListeners` is attached only to the sidebar and to tabs the API itself opens. That confirms the saved-file path is needed.
- The delegation metadata (`status: delegated`, `awaitingChildId`, `childIds`) matches Roo's tests, which is why the saved-file path showed tonight's gate workflow correctly.

## Suggested order
1. **R1, R4, R2** (with R14): wrong states and alert noise. These are small code changes with the biggest effect on whether you can trust the view.
2. **R3**: persist machines and last states on the hub.
3. **R5 and R15**: one versioned package plus an update path, before adding more machines.
4. **R7, R8**: traffic and message size, before scaling to 8–12 machines.
5. **R6, R9–R13**, then the Low items.
