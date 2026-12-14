# Zoo Hub prototype (transport + state)

Proves the transport: ONE private Dev Tunnel owned by the hub; every beacon connects OUTBOUND as a
tunnel client, signed in silently with the Azure CLI Entra token. No inbound ports, no files.
Tested hub on a Dev Box with beacons on a second Dev Box and a physical corpnet machine.

## Run (Windows PowerShell, corp machine, `az login` already done)
    npm install
    npm test                                              # state machine unit tests (9)
    node src/hub.js --timeout 45 [--for 86400]            # on the hub machine
    node src/beacon.js --label desk-c --ping 15 [--for 0] [--connect-timeout 45]   # on each machine

Hub: logs ONLINE/OFFLINE, state changes, bytes per beacon; marks a beacon OFFLINE after --timeout
seconds without a heartbeat and closes its stream. Only the newest stream from a beacon counts.
Beacon: heartbeat every --ping seconds (0 = off); reconnects after 3 missed pongs; each connect
attempt is bounded by --connect-timeout; prints wire-level (SSH) bytes every minute and a SUMMARY
on exit. The tunnel is private (owner-only), labelled `zoohub`, and reused across runs.

## Stop everything started by the soak test
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ? CommandLine -match 'src[/\\](hub|beacon)\.js' | % { Stop-Process -Id $_.ProcessId -Force }
