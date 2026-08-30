# pi-foundryvtt

A Pi coding-agent extension for Foundry Virtual Tabletop.

It starts Windows Chrome over CDP, loads a named world, runs eval, copies a
module checkout into `Data/modules`, and (when the session-core scripts are
present) injects a Foundry skill pack from the current project.

## Install

```bash
pi install git:github.com/apoapostolov/pi-foundryvtt
```

Reload the Pi session after install.

## What you get

Tools:

- `foundry_cdp` — helper health, CDP status, launch Chrome
- `foundry_use` — status, chrome, load, join, stop, reload, backup, worlds, eval, console, shot, modules
- `foundry_live_sync` — gated copy into `Data/modules` (no `cp`, no `rsync --delete`)

Slash commands: `/foundry`, `/foundry-cdp`, `/foundry-status`, `/foundry-stop`,
`/foundry-reload`, `/live-sync`.

WSL talks to Windows loopback through `cmd.exe` + `curl.exe` and runs
`foundry-qa` on Win11 Node. That avoids the case where WSL `127.0.0.1` is not
the Chrome that actually has DevTools.

## Setup

1. Copy `win/FoundryCdpAgent.vbs` and `win/foundry-cdp-agent.ps1` to
   `C:\Users\Public\` (or point `FVTT_HELPER_VBS` / `FVTT_HELPER_PS1` at them).
   Put the VBS in Startup so the helper listens on `127.0.0.1:9332`.
2. Copy `win/foundry-qa-win.cmd` to `C:\Users\Public\` (or set `FVTT_QA_WIN_CMD`).
3. Chrome Dev with a dedicated profile on port `9333`. `win/launch-chrome-cdp.ps1`
   can start it. The helper's `/launch` route should run that script.
4. Set env:

- `FVTT_URL` Foundry origin. Default `http://127.0.0.1:30000`
- `FVTT_CDP_PORT` Chrome DevTools. Default `9333`
- `FVTT_HELPER_PORT` Loopback helper. Default `9332`
- `FVTT_ADMIN_PW` Setup `/auth` only. Empty by default
- `FVTT_GM_USER` Join as this user only
- `FVTT_WORLD` Default world id. Load still wants an explicit world
- `FVTT_QA_SCRIPT` Override `foundry-qa.mjs`
- `FVTT_MODULES_DIR` Live `Data/modules` for live-sync

Do not put the admin password in git.

`foundry_use load` needs a world id. The extension will not pick one.

Join order is `Gamemaster_QA` (no password) then `Gamemaster`, unless
`FVTT_GM_USER` is set.

## License

MIT. See [LICENSE](LICENSE).
