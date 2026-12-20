# Zoo Hub: overview

Zoo Hub shows every Roo Code task on every desktop VS Code window across your machines in one view, and alerts you
when a task needs an answer or an approval.

## How it works

- **Every VS Code window** with Roo Code listens to Roo's exported API events and keeps its own task list.
- **One window per machine** (the uplink) holds that machine's single connection to the hub and also reads Roo's saved
  task files, so windows without Zoo Hub loaded still appear. Tasks in Roo editor tabs are not shown, except as a
  folder's newest saved task when no live window has that folder open.
- **The hub** runs on one Windows computer. It hosts a private Microsoft Dev Tunnels tunnel that only your Entra
  identity can use, and every machine connects to it outbound over TLS 443. No inbound ports or firewall changes are
  needed.
- Heartbeats run on both ends, so a silent or sleeping machine shows as *Late* and then *Offline* instead of looking
  quiet.
- From any hub window you can read the full pending question or command and answer, approve or reject it; the
  owning window delivers the reply only if that exact request is still pending.

Supported hosts and installation: see the [README](../README.md). A record of the original design review is in
[review.md](review.md).
