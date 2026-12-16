# Zoo Hub

One view of your [Roo Code](https://github.com/RooCodeInc/Roo-Code) tasks across all your machines (Dev Boxes,
workstations, your laptop), with a notification when a task asks a question, needs approval, gets stuck or finishes,
or when a machine goes offline. Support for [Zoo Code](https://github.com/Zoo-Code-Org/Zoo-Code), the community fork
that continues Roo Code, is planned.

> **Status: early prototype (v0.1.0).** Tested on three Windows machines under its earlier name, Roo Hub. Known
> issues are listed in [docs/review.md](docs/review.md). Not affiliated with or endorsed by the Roo Code or Zoo Code
> projects.

## How it works

- **Every VS Code window with Roo Code** reports its tasks: live through Roo's extension API, and from Roo's saved
  task files for tasks the API doesn't report (for example Roo chats opened in an editor tab).
- **One window per machine** carries the connection. If it closes, another window on that machine takes over.
- **One computer runs the hub**: the **Zoo Hub** view in the activity bar, a status-bar count of tasks that need you,
  and notifications.
- Machines reach the hub through a **private Microsoft Dev Tunnel** that only your account can use. Connections are
  outbound only; the hub itself listens only on `127.0.0.1`.

Details: [design](docs/design.md) · [design and implementation review](docs/review.md).

## Requirements

To build:

- Python 3.10 or later, Node.js 22 or later and npm, with access to the npm registry.

To run:

- Windows, desktop VS Code 1.90 or later, Roo Code 3.53.x.
- Azure CLI signed in (`az login`) with a Microsoft Entra account that can use Dev Tunnels. Alternatively, sign in
  with *Zoo Hub: Sign in with your Microsoft account*.

## Build

```shell
python scripts/build.py
```

Deletes existing `zoo-hub-*.vsix` files in the repo root, installs recorded dependencies (`npm ci`), then writes
`zoo-hub-<version>.vsix` there and prints its path without changing VS Code. CI builds the same package
(see run artifacts). Log: `zoohub-build.log` in the system temp folder.

## Install

Install the built `.vsix` into desktop VS Code on Windows; do not install Zoo Hub inside WSL. Open VS Code windows
load it on their next reload. WSL windows do not load it yet; support for Roo Code in WSL is planned.

## Use

- On the hub computer, open the **Zoo Hub** icon in the activity bar. Hover over a task to see its question, the
  command waiting for approval, or its completion summary.
- To move the hub, run *Zoo Hub: Stop showing all machines on this computer (disable hub)* on the old computer, then
  *Zoo Hub: Show all machines on this computer (enable hub)* on the new one. Enable it on one computer only.
- Diagnostics: *Zoo Hub: Show connection status*, *Zoo Hub: Show log*, `scripts\status.ps1`, and
  `%LOCALAPPDATA%\ZooHub\logs`.

## Limitations in v0.1.0

- View only: you answer a task in that machine's VS Code.
- Notifications appear in one window on the hub computer.
- See [docs/review.md](docs/review.md) for the full list and suggested fixes.

## Development

```shell
npm test                                   # unit, end-to-end, activation and build tests; VS Code is stubbed
node --test prototype/test/state.test.js   # state tests of the transport prototype
```

`prototype/` holds the Dev Tunnels transport prototype used for the measurements in the design (section 8).

## License

[MIT](LICENSE.txt). This project follows the [Microsoft Open Source Code of Conduct](CODE_OF_CONDUCT.md).
