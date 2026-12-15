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

- Windows PowerShell 5.1, Node.js 22 or later and npm, with access to the npm registry.

To run:

- Windows, desktop VS Code 1.90 or later, Roo Code 3.53.x.
- Azure CLI signed in (`az login`) with a Microsoft Entra account that can use Dev Tunnels. Alternatively, sign in
  with *Zoo Hub: Sign in with your Microsoft account*.

## Build

```powershell
powershell -ExecutionPolicy Bypass -File scripts\build.ps1
```

This first deletes existing `zoo-hub-*.vsix` files in the repo root, installs recorded dependencies (`npm ci`),
then writes `zoo-hub-<version>.vsix` there without changing VS Code. Every CI run builds the same package
(see the run's artifacts). Log: `%TEMP%\zoohub-build.log`.

## Install

Install on Windows, also when you use Roo Code in WSL windows; do not install Zoo Hub inside WSL.

```powershell
# Install a package you built or downloaded (no build tools needed):
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Vsix zoo-hub-0.1.0.vsix
# Or build from this checkout, then install:
powershell -ExecutionPolicy Bypass -File scripts\install.ps1
```

Add `-Hub` on the one computer that shows all machines, and `-NewWindow` to open one new, empty VS Code window.
The script stops if desktop VS Code is missing or too old. Missing Roo Code or Azure CLI sign-in triggers a warning,
not a stop. It removes older *Roo Hub* builds unless VS Code cannot list extensions; then it warns and leaves them.
Running VS Code windows load Zoo Hub on their next reload. Log: `%TEMP%\zoohub-install.log`.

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

```powershell
npm test                                   # unit, end-to-end and activation tests; VS Code is stubbed
node --test prototype/test/state.test.js   # state tests of the transport prototype
```

`prototype/` holds the Dev Tunnels transport prototype used for the measurements in the design (section 8).

## License

[MIT](LICENSE.txt). This project follows the [Microsoft Open Source Code of Conduct](CODE_OF_CONDUCT.md).
