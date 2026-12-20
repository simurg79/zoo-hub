# Zoo Hub

See [Roo Code](https://github.com/RooCodeInc/Roo-Code) tasks across Dev Boxes, workstations, your laptop and WSL
in one view. Get notified when tasks ask a question, need approval, get stuck or finish.
Support for [Zoo Code](https://github.com/Zoo-Code-Org/Zoo-Code), the community fork that continues Roo Code, is planned.

> **Status: early prototype (v0.1.0).** Tested on three Windows machines under its earlier name, Roo Hub. Known
> issues are listed in [docs/review.md](docs/review.md). Not affiliated with or endorsed by the Roo Code or Zoo Code
> projects.

## How it works

- **Every VS Code window with Roo Code** reports its active task and the parent tasks above it, live through Roo's
  extension API. For each folder with no open Roo window, the most recent task in Roo's saved task files and its
  parents are shown. Other tasks, such as finished sibling subtasks or Roo chats in an editor tab, are not shown.
- **One window per machine** carries the connection. If it closes, another window on that machine takes over.
- **One computer runs the hub**: the **Zoo Hub** view in the activity bar, a status-bar count of tasks that need you,
  and notifications. A second computer with the hub enabled refuses to host while the first one answers, and shows
  which computer hosts until you take over.
- Machines reach the hub through a **private Microsoft Dev Tunnel** that only your account can use. Connections are
  outbound only; the hub itself listens only on `127.0.0.1`.

Details: [design](docs/design.md) · [design and implementation review](docs/review.md).

## Requirements

To build:

- Python 3.10 or later, Node.js 22 or later and npm, with access to the npm registry.

To run:

- Regular desktop VS Code 1.90 or later on Windows, including WSL windows; Roo Code 3.53.x.
- On Windows and in each monitored WSL distribution, sign in with `az login` using a Microsoft Entra account
  with Dev Tunnels access, or use *Zoo Hub: Sign in with your Microsoft account*.

Insiders, extra profiles, browser sessions, and SSH, Dev Container and Remote Tunnels windows are unsupported;
their tasks do not appear on the hub. Non-WSL remote windows log "not supported".

## Build

```shell
python scripts/build.py
```

Deletes existing `zoo-hub-*.vsix` files in the repo root, installs recorded dependencies (`npm ci`), then writes
`zoo-hub-<version>.vsix` there and prints its path without changing VS Code. CI builds the same package
(see run artifacts). Log: `zoohub-build.log` in the system temp folder.

## Install

Install the built `.vsix` in desktop VS Code on Windows and inside each WSL distribution you want to monitor.
Each distribution appears as its own machine. Open windows load the installed version on reload.
The hub runs only in a Windows window.

## Use

- On the hub computer, open the **Zoo Hub** icon in the activity bar. Hover over a task to see its full question and
  suggested answers, the full command waiting for approval, or its completion summary; click it to open the details.
  A command too long to send shows "(command too long to send)"; a question too long to send shows "(question too
  long to send)".
- To answer from the hub, click a task that asks a question or needs approval, or use its reply icon. In the answer
  panel, pick a suggested answer (text in the box is sent before it as a note), send your own text, or **Approve** or
  **Reject** a command, tool or MCP request. The panel shows **Delivered**, **Refused** or **Failed** with the reason;
  with no confirmation in 30 seconds it shows Failed. Tasks that can't be answered from the hub (for example from
  saved files only, or on an offline machine) open read-only with the reason. Messages `answer` and `answerResult`
  use protocol schema 5, so every window needs this Zoo Hub version.
- To move the hub, run *Zoo Hub: Show all machines on this computer (enable hub)* on the new computer, then
  *Zoo Hub: Take over the hub* there and confirm; the old computer stops hosting and shows the new one's name. Or
  stop the old hub first (disable it or switch that computer off); the new one then hosts at once. A hub computer
  that comes back while another hosts steps down instead of taking the hub back.
- *Take over the hub* works whenever this computer is not hosting, including after an error or a hub conflict; it
  removes leftover relay connections before hosting.
- If the hub computer crashes or powers off without closing VS Code, its leftover relay connection can block hosting.
  When it comes back, it remembers it was the hub, removes that connection and hosts again automatically. A clean
  close or reload tries to release the connection (up to 3 seconds).
- If two computers push each other off the relay twice within 5 minutes, automatic recovery stops and the status bar
  shows **hub conflict**. Disable or stop the extra hub, then run *Take over the hub* on the one that should host.
- Every supported window shows a machine status item: **Zoo Hub** (connected), **waiting**, **sign in** or
  **incompatible**.
  Its tooltip gives the cause; click it to sign in or to see the connection status. A machine that needs to sign in
  but still reaches the hub shows "sign-in needed" in the hub view. While the hub is unreachable, machines retry
  less often, up to every 2 minutes.
- Machines show *Late* after 3 missed check-ins and *Offline* after 10, without alerts. The view shows
  **Hub disconnected** when the hub cannot check machines because its tunnel is down or the computer slept.
- If a window stops checking in but its machine still reports, it shows *stale*. Its tasks show their last known
  state, don't count toward "needs you" and don't alert. After 10 minutes without Roo events, a running task
  shows "no Roo events for ...": a hint, not an alert or a failure.
- If Roo Code stops sending events while its task files keep changing, the window shows "Roo API silent · from
  saved task files" and its tasks show their saved state until Roo's events resume.
- A saved task that still looks running shows *Unknown* after 10 minutes without file changes, or once its window
  closes, until its files change.
- Roo Code's custom storage path setting is followed; a change takes effect after a window reload.
- If watching saved task files fails, Zoo Hub logs an error and *Show connection status* says so; saved-task
  updates may then be up to 10 minutes late.
- Diagnostics: *Zoo Hub: Show connection status* (also lists windows that still need a reload after an update and,
  on the hub, the relay traffic Zoo Hub measured this month),
  *Zoo Hub: Show log*, `scripts\status.ps1`, `%LOCALAPPDATA%\ZooHub\logs`, and inside WSL
  `~/.local/share/ZooHub/logs`.

## Limitations in v0.1.0

- Answering from the hub sends text only; it does not switch Roo's mode. Tool and MCP approvals show a summary only.
- Notifications appear in every VS Code window on the hub computer, plus one Windows notification.
- See [docs/review.md](docs/review.md) for the full list and suggested fixes.

## Development

```shell
npm test                                   # unit, end-to-end, activation and build tests; VS Code is stubbed
node --test prototype/test/state.test.js   # state tests of the transport prototype
```

`prototype/` holds the Dev Tunnels transport prototype used for the transport measurements behind the design.

## License

[MIT](LICENSE.txt). This project follows the [Microsoft Open Source Code of Conduct](CODE_OF_CONDUCT.md).
