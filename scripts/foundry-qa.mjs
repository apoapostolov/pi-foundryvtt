#!/usr/bin/env node
/**
 * foundry-qa.mjs — fast CDP driver for the Foundry VTT instance.
 *
 * Commands:
 *   launch | join [--user NAME] | stop | backup | reload | wait MS
 *   status | worlds | eval 'EXPR' | eval-file PATH.js
 *   shot [PATH] | console [N]
 *   open actor|item <nameOrId>     # render sheet, return title/cls/size
 *   click-entry items|actors <name> # directory: click .entry-name (not li)
 *   sync [REPO] [LIVE]             # rsync package → live Data install
 *   chain …                        # multi-step one process (preferred)
 *
 * Protocol path (v14 HTTP, same Chrome session) first; DOM click is fallback.
 *   POST /auth {adminPassword}
 *   POST /setup {action:launchWorld|createBackup} via game.post / game.createBackup
 *   POST /join {action:join|loginAs|shutdown}
 *   GET  /api/status  (Node poll, no UI)
 *
 * World selection (NO hardcoded world — the agent chooses):
 *   --world <id> flag (any position) > FVTT_WORLD env > auto-detect from an
 *   already-open game page > error listing available worlds.
 *   Run `foundry-qa worlds` to list world ids.
 * User: --user <name> or FVTT_GM_USER. Else Gamemaster_QA then Gamemaster.
 *
 * Chain examples (one CDP session — fewer round-trips than N shell calls):
 *   foundry-qa chain --launch --eval '(async()=>{...})()' --shot /tmp/a.png
 *   foundry-qa chain --reload --launch --eval-file /tmp/check.js --shot /tmp/x.png
 *   foundry-qa chain 'launch && eval:(...)() && shot:/tmp/a.png && reload'
 *
 * HARD rules:
 *   - Never put ?query on Foundry routes (/game?t=… corrupts body.game class).
 *   - Prefer eval/DOM over vision. Shots do not auto-vision.
 *   - After code commits: sync live, then tell user F5 or restart.
 *
 * Env: FVTT_CDP_PORT FVTT_URL FVTT_ADMIN_PW FVTT_GM_USER FVTT_WORLD FVTT_USER
 *      FVTT_SYNC_SRC FVTT_SYNC_DST (sync: env or explicit args, no defaults)
 *
 * No computer-use, no vision model. Pure CDP Runtime.evaluate.
 * Node 22+ global WebSocket — zero deps.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Node 22+ global WebSocket (no ws dependency needed).

const CDP_PORT = process.env.FVTT_CDP_PORT || "9333";
const FVTT = process.env.FVTT_URL || "http://127.0.0.1:30000";
const ADMIN_PW = process.env.FVTT_ADMIN_PW || "";
// Join-user preference: Gamemaster_QA first (no password), then Gamemaster.
// FVTT_GM_USER, if set, is the only name tried.
const GM_USERS = process.env.FVTT_GM_USER
  ? [process.env.FVTT_GM_USER]
  : ["Gamemaster_QA", "Gamemaster"];

// World is AGENT-CHOSEN, never hardcoded: --world flag wins, then
// FVTT_WORLD env, then the last world this machine was actually in,
// then auto-detect from an already-open game page, then an error.
function lastWorldPath() {
  return path.join(os.homedir(), ".hermes", "foundry", "last-world");
}
function readLastWorld() {
  try {
    const text = fs.readFileSync(lastWorldPath(), "utf8").trim();
    return text || null;
  } catch {
    return null;
  }
}
function writeLastWorld(id) {
  if (!id) return;
  try {
    fs.mkdirSync(path.dirname(lastWorldPath()), { recursive: true });
    fs.writeFileSync(lastWorldPath(), `${id}\n`);
  } catch {
    /* ignore */
  }
}
function worldFromArgs(argv) {
  const i = argv.indexOf("--world");
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return null;
}
const WORLD = worldFromArgs(process.argv.slice(2)) || process.env.FVTT_WORLD || readLastWorld() || null;

function userFromArgs(argv) {
  const i = argv.indexOf("--user");
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  return null;
}
let JOIN_OVERRIDE = null;
const JOIN_USER =
  userFromArgs(process.argv.slice(2)) || process.env.FVTT_USER || null;

function joinNames() {
  if (JOIN_OVERRIDE) return [JOIN_OVERRIDE];
  if (JOIN_USER) return [JOIN_USER];
  return GM_USERS;
}

// Sync has NO baked project defaults. src/dst come from explicit args
// or env — the developing agent decides what to sync and where.
const SYNC_SRC = process.env.FVTT_SYNC_SRC || null;
const SYNC_DST = process.env.FVTT_SYNC_DST || null;

const DISTRO = process.env.WSL_DISTRO || "Ubuntu-24.04";
const WSL_USER = process.env.FVTT_WSL_USER || "apoapostolov";

function hostSide() {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return "wsl";
  if (process.platform === "win32") return "win11";
  return "linux";
}

function wslHome() {
  if (hostSide() === "win11") {
    return path.join("\\\\wsl.localhost", DISTRO, "home", WSL_USER);
  }
  return process.env.HOME || `/home/${WSL_USER}`;
}

function worldsDir() {
  return path.join(wslHome(), "FoundryData.14", "Data", "worlds");
}

function defaultShotPath() {
  return hostSide() === "win11"
    ? path.join(process.env.TEMP || process.env.TMP || ".", "foundry-shot.png")
    : "/tmp/foundry-shot.png";
}

function toWslFs(fp) {
  const n = String(fp).replace(/\\/g, "/");
  const drive = n.match(/^([A-Za-z]):\/(.*)$/);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
  return n;
}

function resolveExisting(fp) {
  if (!fp) return null;
  const tries = [fp];
  const drive = String(fp).match(/^([A-Za-z]):[\\/](.*)$/);
  if (drive) {
    tries.push(`/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`);
    tries.push(path.join("\\\\wsl.localhost", DISTRO, "mnt", drive[1].toLowerCase(), drive[2]));
  }
  const mnt = String(fp).replace(/\\/g, "/").match(/^\/mnt\/([a-z])\/(.*)$/);
  if (mnt) tries.push(`${mnt[1].toUpperCase()}:\\${mnt[2].replace(/\//g, "\\")}`);
  if (hostSide() === "win11" && String(fp).startsWith("/")) {
    tries.push(path.join("\\\\wsl.localhost", DISTRO, ...fp.split("/").filter(Boolean)));
  }
  const eaten = String(fp).replace(/\\/g, "/").match(/^[A-Za-z]:\/wsl(?:\.localhost|\$)\/[^/]+\/(.*)$/i);
  if (eaten) {
    tries.push(`/${eaten[1]}`);
    tries.push(path.join("\\\\wsl.localhost", DISTRO, ...eaten[1].split("/").filter(Boolean)));
  }
  for (const candidate of tries) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* skip */
    }
  }
  return null;
}

function getPages() {
  return new Promise((resolve, reject) => {
    http
      .get(`http://127.0.0.1:${CDP_PORT}/json/list`, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data).filter((p) => p.type === "page"));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = process.argv.slice(2);
  // Skip --world <id> pairs when locating the command word.
  const cmdArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--world" || args[i] === "--user") {
      i++; // skip the value
      continue;
    }
    cmdArgs.push(args[i]);
  }
  const cmd = cmdArgs[0] || "launch";

  if (cmd === "side") {
    console.log(JSON.stringify({
      host: hostSide(),
      cdp: `127.0.0.1:${CDP_PORT}`,
      fvtt: FVTT,
      worldsDir: worldsDir(),
      node: process.execPath,
    }));
    return;
  }

  const pages = await getPages();
  if (!pages.length) {
    console.error("ERR: no CDP pages. Is Chrome Dev running on :" + CDP_PORT + "?");
    process.exit(1);
  }
  const target = pages.find((p) => p.url.includes("30002")) || pages[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let msgId = 1;
  const pending = {};
  const consoleLog = [];

  function send(method, params) {
    params = params || {};
    return new Promise((resolve) => {
      const id = msgId++;
      pending[id] = resolve;
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending[m.id]) {
      pending[m.id](m.result);
      delete pending[m.id];
    }
    if (m.method === "Runtime.consoleAPICalled") {
      const text = m.params.args
        .map((a) => a.value || a.description || a.type || "")
        .join(" ")
        .substring(0, 300);
      consoleLog.push(`[${m.params.type}] ${text}`);
    }
    if (m.method === "Runtime.exceptionThrown") {
      const ed = m.params.exceptionDetails;
      consoleLog.push(
        `[EXCEPTION] ${((ed.exception && ed.exception.description) || ed.text || "").substring(0, 600)}`
      );
    }
  };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");

  async function evalJs(expression, awaitPromise = false) {
    const r = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise,
    });
    if (!r) return undefined;
    if (r.exceptionDetails) {
      const ed = r.exceptionDetails;
      const msg =
        (ed.exception && (ed.exception.description || ed.exception.value)) ||
        ed.text ||
        "eval error";
      throw new Error(String(msg));
    }
    return r.result ? r.result.value : undefined;
  }

  // Foundry server sets bodyClass from url.slice(1).split("/")[0] WITHOUT
  // stripping the query string. /game?t=1 becomes body class "game?t=1",
  // which drops every body.game layout rule (sidebar/chat collapse, huge empty
  // margins). Never navigate to Foundry routes with a query string.
  function cleanUrl(url) {
    try {
      const u = new URL(url, FVTT);
      u.search = "";
      u.hash = "";
      return u.toString().replace(/\/$/, "") || u.origin;
    } catch (e) {
      return String(url).split("?")[0].split("#")[0];
    }
  }

  async function sanitizeBodyClass() {
    return evalJs(`(function() {
      var b = document.body;
      if (!b) return "no-body";
      var before = b.className;
      b.className = before.replace(/\\b(game|join|setup|stream|players|auth|create|update)\\?[^\\s]*/g, "$1");
      if (location.pathname.replace(/\\/$/, "") === "/game" && !b.classList.contains("game")) {
        b.classList.add("game");
      }
      return before === b.className ? "ok" : ("fixed:" + before + " -> " + b.className);
    })()`);
  }

  async function navigate(url) {
    await send("Page.navigate", { url: cleanUrl(url) });
    await sleep(5000);
    await sanitizeBodyClass();
  }

  function parseEvalJson(raw, fallback) {
    if (raw && typeof raw === "object") return raw;
    try {
      return JSON.parse(raw || "null") || fallback;
    } catch {
      return fallback;
    }
  }

  function fetchApiStatus() {
    const url = new URL("/api/status", FVTT).href;
    return new Promise((resolve) => {
      const req = http.get(url, { timeout: 3000 }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            resolve(null);
          }
        });
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => {
        req.destroy();
        resolve(null);
      });
    });
  }

  function worldVersionDrift(worldId) {
    if (!worldId) return null;
    try {
      const wj = JSON.parse(
        fs.readFileSync(path.join(worldsDir(), worldId, "world.json"), "utf8")
      );
      const sj = JSON.parse(
        fs.readFileSync(
          path.join(wslHome(), "FoundryData.14", "Data", "systems", wj.system, "system.json"),
          "utf8"
        )
      );
      return {
        system: wj.system,
        worldSystem: wj.systemVersion || null,
        installedSystem: sj.version || null,
        worldCore: wj.coreVersion || null,
        systemChanged: !!(wj.systemVersion && sj.version && wj.systemVersion !== sj.version),
      };
    } catch {
      return null;
    }
  }

  async function waitForWorldActive(worldId, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const s = await fetchApiStatus();
      if (s && s.active && (!worldId || s.world === worldId)) return s;
      if (s && s.active && worldId && s.world !== worldId) {
        return { conflict: s.world, ...s };
      }
      await sleep(2000);
    }
    return null;
  }

  async function waitForWorldStopped(timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const s = await fetchApiStatus();
      if (s && s.active === false) return s;
      await sleep(1500);
    }
    return null;
  }

  async function protocolAdminLogin() {
    const raw = await evalJs(
      `(async function() {
        if (document.querySelector('#join-username, form[name=join]')) {
          return JSON.stringify({ok:false, err:'skip-join-page'});
        }
        var path = location.pathname.replace(/\\/$/, '');
        if (path !== '/auth' && !document.querySelector('#auth-password, input[name=adminPassword]')) {
          return JSON.stringify({ok:false, err:'no-auth'});
        }
        try {
          var res = await fetch(location.origin + '/auth', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({adminPassword: ${JSON.stringify(ADMIN_PW)}})
          });
          return JSON.stringify({ok:true, status: res.status, redirected: !!res.redirected, url: res.url || ''});
        } catch (e) {
          return JSON.stringify({ok:false, err: String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function protocolJoin() {
    const raw = await evalJs(
      `(async function() {
        var preferred = ${JSON.stringify(joinNames())};
        if (typeof game === 'undefined' || !game.users) {
          return JSON.stringify({ok:false, err:'no-users'});
        }
        var picked = null;
        for (var i = 0; i < preferred.length; i++) {
          picked = (game.users.getName && game.users.getName(preferred[i]))
            || game.users.find(function(u){ return u.name === preferred[i]; });
          if (picked) break;
        }
        if (!picked) {
          var known = [];
          game.users.forEach(function(u){ known.push(u.name); });
          return JSON.stringify({ok:false, err:'no-user', known: known});
        }
        var joinURL = (foundry.utils && foundry.utils.getRoute) ? foundry.utils.getRoute('join') : '/join';
        try {
          var response;
          if (foundry.utils && foundry.utils.fetchJsonWithTimeout) {
            response = await foundry.utils.fetchJsonWithTimeout(joinURL, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({action:'join', userId: picked.id, password:'', username: picked.name})
            });
          } else {
            var res = await fetch(joinURL, {
              method: 'POST',
              credentials: 'same-origin',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({action:'join', userId: picked.id, password:'', username: picked.name})
            });
            response = JSON.parse(await res.text());
          }
          if (response && response.status === 'success' && response.redirect) {
            return JSON.stringify({ok:true, name: picked.name, redirect: response.redirect});
          }
          return JSON.stringify({ok:false, err:'join-bad', response: response});
        } catch (e) {
          return JSON.stringify({ok:false, err: String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function protocolLoginAs(name) {
    const raw = await evalJs(
      `(async function() {
        var want = ${JSON.stringify(name)};
        if (typeof game === 'undefined' || !game.users) {
          return JSON.stringify({ok:false, err:'no-users'});
        }
        if (game.user && game.user.name === want) {
          return JSON.stringify({ok:true, already:true, name: want});
        }
        var picked = (game.users.getName && game.users.getName(want))
          || game.users.find(function(u){ return u.name === want; });
        if (!picked) return JSON.stringify({ok:false, err:'no-user'});
        var joinURL = (foundry.utils && foundry.utils.getRoute) ? foundry.utils.getRoute('join') : '/join';
        try {
          var res = await fetch(joinURL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({action:'loginAs', userId: picked.id})
          });
          var text = await res.text();
          var response = null;
          try { response = JSON.parse(text); } catch (e) {}
          if (response && response.status === 'success') {
            return JSON.stringify({
              ok:true,
              name: picked.name,
              redirect: response.redirect || ((foundry.utils && foundry.utils.getRoute) ? foundry.utils.getRoute('game') : '/game')
            });
          }
          return JSON.stringify({ok:false, err:'loginAs-bad', status: res.status, body: text.slice(0,200)});
        } catch (e) {
          return JSON.stringify({ok:false, err: String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function protocolLaunch(worldId) {
    const raw = await evalJs(
      `(async function() {
        var id = ${JSON.stringify(worldId)};
        if (typeof game === 'undefined') return JSON.stringify({ok:false, err:'no-game'});
        if (game.ready) {
          return JSON.stringify({ok:true, already:true, world: game.world && game.world.id});
        }
        var w = null;
        try {
          if (game.worlds) {
            w = (game.worlds.get && game.worlds.get(id)) || null;
            if (!w) game.worlds.forEach(function(x){ if (x.id === id) w = x; });
          }
        } catch (e) {}
        var needBackup = false;
        var newer = foundry.utils && foundry.utils.isNewerVersion;
        if (w && newer) {
          var sys = game.systems && game.systems.get(w.system);
          if (sys && w.systemVersion && newer(sys.version, w.systemVersion)) needBackup = true;
          if (game.release && w.coreVersion && newer(game.release.version, w.coreVersion)) needBackup = true;
        }
        var noBackups = game.data && game.data.options && game.data.options.noBackups;
        if (needBackup && !noBackups && typeof game.createBackup === 'function' && w) {
          try {
            var backed = await game.createBackup({type:'world', id:w.id, title:w.title}, {dialog:false});
            if (backed === false) return JSON.stringify({ok:false, err:'backup-declined'});
          } catch (e) {
            return JSON.stringify({ok:false, err:'backup-err:' + String(e)});
          }
        }
        try {
          if (typeof game.post === 'function') {
            await game.post({action:'launchWorld', world:id}, {notify:false});
            return JSON.stringify({ok:true, world:id, backup:needBackup && !noBackups});
          }
          var res = await fetch(location.origin + '/setup', {
            method:'POST',
            credentials:'same-origin',
            headers:{'Content-Type':'application/json'},
            body: JSON.stringify({action:'launchWorld', world:id})
          });
          var body = await res.text();
          if (res.ok) return JSON.stringify({ok:true, world:id, backup:needBackup && !noBackups, via:'fetch'});
          return JSON.stringify({ok:false, err:'launch-http:' + res.status, body: body.slice(0,200)});
        } catch (e) {
          return JSON.stringify({ok:false, err:'launch-err:' + String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function protocolBackup(worldId) {
    const raw = await evalJs(
      `(async function() {
        var id = ${JSON.stringify(worldId)};
        if (typeof game === 'undefined') return JSON.stringify({ok:false, err:'no-game'});
        if (game.ready) return JSON.stringify({ok:false, err:'world-active'});
        if (typeof game.createBackup !== 'function') return JSON.stringify({ok:false, err:'no-createBackup'});
        var w = null;
        try {
          if (game.worlds) {
            w = (game.worlds.get && game.worlds.get(id)) || null;
            if (!w) game.worlds.forEach(function(x){ if (x.id === id) w = x; });
          }
        } catch (e) {}
        var title = (w && w.title) || id;
        try {
          var ok = await game.createBackup({type:'world', id:id, title:title}, {dialog:false});
          return JSON.stringify({ok: !!ok, world:id});
        } catch (e) {
          return JSON.stringify({ok:false, err: String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function protocolStop() {
    const raw = await evalJs(
      `(async function() {
        var ready = typeof game !== 'undefined' && !!game.ready;
        try {
          if (ready) {
            var res = await fetch(location.origin + '/setup', {
              method:'POST',
              credentials:'same-origin',
              headers:{'Content-Type':'application/json'},
              body: JSON.stringify({shutdown:true}),
              redirect:'follow'
            });
            return JSON.stringify({ok:true, via:'setup', status:res.status, url:res.url || ''});
          }
          var joinURL = (foundry.utils && foundry.utils.getRoute) ? foundry.utils.getRoute('join') : '/join';
          var res2 = await fetch(joinURL, {
            method:'POST',
            credentials:'same-origin',
            headers:{'Content-Type':'application/json'},
            body: JSON.stringify({action:'shutdown'})
          });
          var text = await res2.text();
          var json = null;
          try { json = JSON.parse(text); } catch (e) {}
          if (json && (json.status === 'success' || json.redirect)) {
            return JSON.stringify({ok:true, via:'join', redirect: json.redirect || '/setup'});
          }
          return JSON.stringify({ok:false, err:'stop-bad', status:res2.status, body:text.slice(0,200)});
        } catch (e) {
          return JSON.stringify({ok:false, err: String(e)});
        }
      })()`,
      true
    );
    return parseEvalJson(raw, { ok: false, err: "eval-failed" });
  }

  async function recoverToSetup() {
    const LIMIT = 60000;
    const t0 = Date.now();
    while (Date.now() - t0 < LIMIT) {
      const st = await probeState();
      const api = await fetchApiStatus();
      if (api && api.active) return { ok: false, err: "world-active", world: api.world };
      if (st.path === "/setup" && !st.pw && (st.worldCards || st.hasPost)) return { ok: true };
      if (st.path === "/auth" || (st.pw && !st.joinForm && st.path !== "/join")) {
        const auth = await protocolAdminLogin();
        if (!auth.ok && auth.err !== "no-auth" && auth.err !== "skip-join-page") {
          await adminLogin();
        }
        await navigate(`${FVTT}/setup`);
        await sleep(2000);
        continue;
      }
      if (st.path !== "/setup") {
        await navigate(`${FVTT}/setup`);
        await sleep(2000);
        continue;
      }
      await sleep(2000);
    }
    return { ok: false, err: "setup-timeout" };
  }

  // ---- Recovery state machine -----------------------------------------
  // Probe the page and report which step of the boot flow we are at.
  // Converges from ANY state: setup-auth, setup-cards, migration dialog,
  // migration-in-progress, join form, world booting, or already ready.
  async function probeState() {
    const raw = await evalJs(`(function() {
      var out = { path: location.pathname.replace(/\\/$/, ""), ready: false, world: null };
      try {
        out.ready = typeof game !== 'undefined' && !!game.ready;
        if (out.ready && game.world) out.world = game.world.id;
        out.user = (out.ready && game.user && game.user.name) || null;
        out.isGM = !!(out.ready && game.user && game.user.isGM);
        out.hasPost = typeof game !== 'undefined' && typeof game.post === 'function';
        out.hasUsers = typeof game !== 'undefined' && !!game.users;
        out.pw = !!document.querySelector('#auth-password, input[name=adminPassword], input[name=password], input[type=password]');
        // v14 join is ApplicationV2 JoinGameForm: #join-username + form[name=join].
        // #join-game-form is the AppV2 part id, not a <select name=userid>.
        out.joinForm = !!(document.querySelector('#join-username, form[name=join], #join-game-form, #join-game'));
        // v14 migration DialogV2: checkbox createBackup + yes button
        out.migrationDlg = !!document.querySelector('input[name=createBackup]');
        out.worldCards = document.querySelectorAll('.world-card, [data-world-id], .package[data-package-id]').length > 0;
        // Foundry's error view (templates/views/error.hbs): shown after a
        // reboot lands on a sub-path that throws. Go Back anchor -> setup.
        var errorArticle = document.querySelector('article#error, #error.error');
        out.errorPage = !!errorArticle;
        if (errorArticle) {
          var back = errorArticle.querySelector('a[href], a.button, #error a');
          out.errorHref = (back ? back.getAttribute('href') : '') || null;
        }
        out.goBack = !!document.querySelector('#error a, #error .button, a[data-action=goBack], article#error a');
        out.running = (function() {
          var cards = document.querySelectorAll('.world-card, [data-world-id], .package[data-package-id]');
          for (var i = 0; i < cards.length; i++) {
            var c = cards[i];
            if (c.querySelector('[data-action=worldStop], .active, .running')) {
              return c.getAttribute('data-package-id') || c.getAttribute('data-world-id') || (c.textContent || '').trim().split('\\n')[0].trim();
            }
          }
          return null;
        })();
        out.migrating = /being migrated|migration in process|migrating (world|core|package|system) data/i.test(
          document.body ? (document.body.innerText || '') : '');
      } catch (e) { out.err = String(e); }
      return JSON.stringify(out);
    })()`);
    try { return JSON.parse(raw || "{}"); } catch (e) { return { err: String(e) }; }
  }

  async function adminLogin() {
    return evalJs(`(function() {
      // Never treat the world-join password as admin auth.
      if (document.querySelector('#join-username, form[name=join]')) return 'skip-join-page';
      var pw = document.querySelector('#auth-password, input[name=adminPassword]')
        || document.querySelector('input[name=password], input[type=password]');
      if (!pw) return 'no-pw';
      var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(pw, ${JSON.stringify(ADMIN_PW)});
      pw.dispatchEvent(new Event('input', { bubbles: true }));
      var btn = document.querySelector('button[type=submit], .bright');
      if (btn) { btn.click(); return 'login-clicked'; }
      var form = pw.closest('form');
      if (form) { form.submit(); return 'form-submitted'; }
      return 'no-btn';
    })()`);
  }

  async function joinAsGM() {
    return evalJs(`(function() {
      var preferred = ${JSON.stringify(GM_USERS)};
      var setNative = function(el, val) {
        var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      };
      var form = document.querySelector('#join-game-form, form[name=join], #join-game form, form.application');
      var nameInput = document.querySelector('#join-username, input[name=username]');
      var sel = document.querySelector('select[name=userid]');
      if (!form && !nameInput && !sel) return 'no-join-form';
      var pickedName = null;
      var known = [];
      try {
        if (typeof game !== 'undefined' && game.users) {
          known = game.users.map(function(u) { return u.name; });
        }
      } catch (e) {}
      for (var i = 0; i < preferred.length; i++) {
        if (!known.length || known.indexOf(preferred[i]) !== -1) {
          pickedName = preferred[i];
          if (known.length || i === 0) break;
        }
      }
      if (!pickedName && known.length) {
        pickedName = known.find(function(n) { return n === 'Gamemaster_QA' || n === 'Gamemaster'; }) || null;
      }
      // v14: JoinGameForm uses a text field. Username must exist in game.users.
      if (nameInput && pickedName) setNative(nameInput, pickedName);
      // v13 fallback: <select name=userid>
      if (sel) {
        sel.disabled = false;
        var options = Array.from(sel.options);
        var opt = null;
        if (pickedName) {
          opt = options.find(function(o) { return (o.text || '').trim() === pickedName; })
            || options.find(function(o) { return (o.text || '').includes(pickedName); });
        }
        if (opt) {
          sel.value = opt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          pickedName = (opt.text || '').trim() || pickedName;
        }
      }
      var pw = document.querySelector('#join-password, form[name=join] input[name=password], input[name=password]');
      if (pw) setNative(pw, '');
      var btn = (form || document).querySelector('button[type=submit][name=join], button[type=submit], button.bright');
      if (btn) {
        btn.click();
        return 'joined:' + (pickedName || 'unset');
      }
      if (form && form.requestSubmit) { form.requestSubmit(); return 'submitted:' + (pickedName || 'unset'); }
      return 'no-join-btn';
    })()`);
  }

  async function clickLaunch(worldId) {
    return evalJs(`(function() {
      var tab = document.querySelector('[data-tab="worlds"]');
      if (tab && tab.dataset.action) tab.click();
      var cards = Array.from(document.querySelectorAll('.package[data-package-id], .world-card, [data-world-id]'));
      var card = cards.find(function(c) {
        var id = c.getAttribute('data-package-id') || c.getAttribute('data-world-id') || '';
        var text = c.textContent || '';
        return id === ${JSON.stringify(worldId)} || text.includes(${JSON.stringify(worldId)});
      });
      if (!card) return 'no-world-card:' + cards.map(function(c) { return c.getAttribute('data-package-id'); }).filter(Boolean).slice(0, 12).join(',');
      var play = card.querySelector('[data-action=worldLaunch], .play, .control.play');
      if (play) { play.click(); return 'launched:' + (card.getAttribute('data-package-id') || ''); }
      return 'no-launch-btn';
    })()`);
  }

  // Click the Go Back anchor on Foundry's error view (error.hbs). Returns
  // true when a real button was found and clicked; the page then navigates
  // to the setup URL itself.
  async function clickGoBack() {
    return evalJs(`(function() {
      var err = document.querySelector('article#error, #error.error');
      var a = err ? err.querySelector('a[href], a.button') : document.querySelector('#error a, #error .button, a[data-action=goBack]');
      if (!a) return false;
      a.click();
      return true;
    })()`);
  }

  async function acceptMigration() {
    return evalJs(`(function() {
      var cb = document.querySelector('input[name=createBackup]');
      if (cb && !cb.checked) cb.click(); // keep backup ON (Apo default: make the backup)
      var btn = document.querySelector('button[data-action=yes]');
      if (!btn) {
        var all = Array.from(document.querySelectorAll('button'));
        btn = all.find(function(b) { return /migrat/i.test(b.textContent || ''); });
      }
      if (btn) { btn.click(); return 'migration-accepted'; }
      return 'no-migration-btn';
    })()`);
  }

  // Converge to a ready game from any step of the boot flow.
  // Protocol (same-tab fetch / game.post) first; DOM click is fallback.
  async function recoverToGame() {
    const LIMIT = 240000; // migrations of big worlds can take minutes
    const started = Date.now();
    const log = [];
    let lastKey = "";
    let lastLaunchAt = 0; // suppress re-launch while the server boots/migrates
    let joinWaitStart = 0; // /join without a form = world not coming up

    while (Date.now() - started < LIMIT) {
      const st = await probeState();
      const api = await fetchApiStatus();
      const runningWorld = (api && api.active && api.world) || st.running || null;
      const key = [st.path, st.ready, st.world, st.user, !!st.pw, !!st.joinForm,
        !!st.migrationDlg, !!st.worldCards, runningWorld, st.hasPost].join("|");
      if (key !== lastKey) {
        console.log("state: " + key + (st.err ? " err=" + st.err : ""));
        lastKey = key;
      }

      // Already ready — verify world, then user.
      if (st.ready) {
        if (WORLD && st.world && st.world !== WORLD) {
          console.error(
            `ERR: in world "${st.world}" but --world/FVTT_WORLD="${WORLD}". ` +
            `Relaunch with the right world or drop the flag.`
          );
          process.exit(1);
        }
        const wantUser = JOIN_USER || JOIN_OVERRIDE;
        if (wantUser && st.user && st.user !== wantUser) {
          const swapped = await protocolLoginAs(wantUser);
          if (swapped.ok && !swapped.already && swapped.redirect) {
            log.push("loginAs:" + wantUser);
            await navigate(new URL(swapped.redirect, FVTT).href);
            await sleep(2000);
            continue;
          }
          if (!swapped.ok) {
            log.push("loginAs-fail:" + (swapped.err || "?") + " -> /join");
            await navigate(`${FVTT}/join`);
            await sleep(2000);
            continue;
          }
        } else if (!wantUser && st.isGM === false) {
          const gm = joinNames()[0];
          const swapped = await protocolLoginAs(gm);
          if (swapped.ok && swapped.redirect && !swapped.already) {
            log.push("loginAs-gm:" + gm);
            await navigate(new URL(swapped.redirect, FVTT).href);
            await sleep(2000);
            continue;
          }
          if (!swapped.ok) {
            log.push("player-not-gm -> /join");
            await navigate(`${FVTT}/join`);
            await sleep(2000);
            continue;
          }
        }
        await sanitizeBodyClass();
        writeLastWorld(st.world || WORLD);
        console.log("recovered: ready in world " + (st.world || "?") +
          (st.user ? " as " + st.user : "") +
          (log.length ? " [" + log.join(" -> ") + "]" : ""));
        return true;
      }

      // 0) Critical Failure / error page (error.hbs) after a reboot on a
      //    sub-path. Press Go Back (or its href, which is the setup URL),
      //    then re-enter the boot flow. This used to stall forever in the
      //    /game||... branch below because the error page has no join form.
      if (st.errorPage || st.goBack) {
        log.push("error-page-go-back" + (st.errorHref ? ":" + st.errorHref : ""));
        const clicked = st.errorPage ? await clickGoBack() : false;
        if (!clicked) {
          await navigate(st.errorHref && st.errorHref !== "/" ? new URL(st.errorHref, FVTT).href : `${FVTT}/setup`);
          await sleep(2000);
        } else {
          // Anchor navigation races server boot; let it settle, then recover.
          await sleep(4000);
        }
        continue;
      }

      // 1) Leftover DialogV2 (someone clicked Launch in the UI).
      if (st.migrationDlg) {
        log.push("migration-dom:" + (await acceptMigration()));
        await sleep(3000);
        continue;
      }

      // 2) Join form — POST /join {action:join,userId} first.
      if (st.joinForm) {
        joinWaitStart = 0;
        const joined = await protocolJoin();
        if (joined.ok && joined.redirect) {
          log.push("join:" + joined.name);
          await navigate(new URL(joined.redirect, FVTT).href);
          await sleep(2000);
        } else {
          log.push("join-fallback:" + (joined.err || "?") + ":" + (await joinAsGM()));
          await sleep(3000);
        }
        continue;
      }

      // 2b) Server is migrating / launching. Poll /api/status, do not navigate.
      if (st.migrating) {
        await sleep(3000);
        continue;
      }
      if (lastLaunchAt && Date.now() - lastLaunchAt < 180000 && api && !api.active) {
        await sleep(3000);
        continue;
      }

      // 3) Setup / auth: protocol POST, then DOM fallback.
      if (st.path === "/setup" || st.path === "/auth" || st.worldCards) {
        if (Date.now() - lastLaunchAt < 8000) {
          await sleep(3000);
          continue;
        }
        if (st.path === "/auth" || (st.pw && !st.joinForm)) {
          const auth = await protocolAdminLogin();
          if (auth.ok) {
            log.push("auth:ok");
            await navigate(`${FVTT}/setup`);
          } else if (auth.err === "skip-join-page" || auth.err === "no-auth") {
            log.push("auth-skip:" + auth.err);
          } else {
            log.push("auth-fallback:" + (auth.err || "?") + ":" + (await adminLogin()));
            await sleep(2000);
            await navigate(`${FVTT}/setup`);
          }
          await sleep(2000);
          continue;
        }
        if (runningWorld) {
          if (WORLD && runningWorld !== WORLD) {
            console.error(
              `ERR: world "${runningWorld}" is running. Cannot launch "${WORLD}" ` +
              `without stopping it (destructive to that session). Use foundry-qa stop.`
            );
            process.exit(1);
          }
          log.push("running:" + runningWorld + " -> /join");
          await navigate(`${FVTT}/join`);
          await sleep(2000);
          continue;
        }
        const w = WORLD || null;
        if (!w) {
          let installed = [];
          try {
            installed = fs.readdirSync(worldsDir()).filter((d) =>
              fs.existsSync(path.join(worldsDir(), d, "world.json"))
            ).sort();
          } catch { /* missing dir */ }
          console.error(
            "ERR: no world selected and none running. Pass --world <id> or set FVTT_WORLD. " +
            "Installed: " + JSON.stringify(installed)
          );
          process.exit(1);
        }
        const drift = worldVersionDrift(w);
        if (drift && drift.systemChanged) {
          console.log(
            "system-drift: " + drift.system + " world=" + drift.worldSystem +
            " installed=" + drift.installedSystem + " (backup then launch)"
          );
        }
        const launched = await protocolLaunch(w);
        if (launched.ok) {
          log.push(launched.already ? "already:" + (launched.world || w) :
            (launched.backup ? "launch+backup:" : "launch:") + w);
          lastLaunchAt = Date.now();
          const up = await waitForWorldActive(w, 180000);
          if (up && up.conflict) {
            console.error(`ERR: world "${up.conflict}" became active, wanted "${w}".`);
            process.exit(1);
          }
          if (up && up.active) {
            log.push("api-active:" + up.world);
            await navigate(`${FVTT}/join`);
            await sleep(2000);
          }
        } else {
          log.push("launch-fallback:" + (launched.err || "?") + ":" + (await clickLaunch(w)));
          lastLaunchAt = Date.now();
          await sleep(4000);
        }
        continue;
      }

      // 4) World booting (or migration lock screen) — wait, don't interrupt.
      if (st.path === "/game" || st.path === "/join") {
        // /join with no form for a while = no world running server-side.
        // Fall back to setup and launch instead of waiting forever.
        if (st.path === "/join" && !st.joinForm && !st.migrationDlg) {
          if (runningWorld) {
            joinWaitStart = 0;
            await sleep(3000);
            continue;
          }
          if (!joinWaitStart) joinWaitStart = Date.now();
          if (Date.now() - joinWaitStart > 20000) {
            log.push("join-timeout -> setup");
            joinWaitStart = 0;
            await navigate(`${FVTT}/setup`);
            await sleep(3000);
            continue;
          }
        } else {
          joinWaitStart = 0;
        }
        await sleep(4000);
        continue;
      }

      // 5) Unknown state — hard reset to setup.
      log.push("reset:" + st.path);
      await navigate(`${FVTT}/setup`);
      await sleep(3000);
    }

    console.error("ERR: recovery timed out after " + LIMIT + "ms. Last state: " + JSON.stringify(await probeState()));
    process.exit(1);
  }

  async function ensureInGame() {
    return recoverToGame();
  }

  async function runOne(name, rest) {
    switch (name) {
      case "worlds": {
        // Deterministic world list, no setup-page dance: the running world
        // (if the CDP page is in game) plus all installed worlds from disk.
        const apiW = await fetchApiStatus();
        const stW = await evalJs(
          "JSON.stringify({ready: typeof game !== 'undefined' && !!game.ready, world: (typeof game !== 'undefined' && game.world && game.world.id) || null})"
        );
        const sW = JSON.parse(stW || "{}");
        const worldsDirPath = worldsDir();
        let installed = [];
        try {
          installed = fs
            .readdirSync(worldsDirPath)
            .filter((d) => fs.existsSync(path.join(worldsDirPath, d, "world.json")))
            .sort();
        } catch (e) {
          /* worlds dir missing — leave empty */
        }
        const out = {
          running: (apiW && apiW.active && apiW.world) || (sW.ready ? sW.world : null),
          installed,
        };
        console.log(JSON.stringify(out));
        return out;
      }
      case "launch":
        await ensureInGame();
        console.log("OK: in game, ready=" + true);
        return null;
      case "join": {
        if (rest[0] && !String(rest[0]).startsWith("--")) JOIN_OVERRIDE = rest[0];
        const st0 = await probeState();
        // /join GET logs the current user out. Stay on /game and loginAs when already ready.
        if (!st0.ready) {
          await navigate(`${FVTT}/join`);
          await sleep(2000);
        }
        await recoverToGame();
        const stJ = await evalJs(
          "JSON.stringify({url: location.href, ready: typeof game !== 'undefined' && !!game.ready, world: (typeof game !== 'undefined' && game.world && game.world.id) || null, user: (typeof game !== 'undefined' && game.user && game.user.name) || null})"
        );
        console.log(stJ);
        return stJ;
      }
      case "stop": {
        const apiS = await fetchApiStatus();
        if (!apiS || !apiS.active) {
          console.log(JSON.stringify({ ok: true, stopped: false, reason: "no-world" }));
          return { ok: true, stopped: false };
        }
        if (WORLD && apiS.world && apiS.world !== WORLD) {
          console.error(
            `ERR: world "${apiS.world}" is running, --world="${WORLD}". ` +
            `Drop --world to stop the active world.`
          );
          process.exit(1);
        }
        const stopped = await protocolStop();
        if (!stopped.ok) {
          console.error("ERR: stop failed: " + (stopped.err || JSON.stringify(stopped)));
          process.exit(1);
        }
        const down = await waitForWorldStopped(60000);
        await navigate(`${FVTT}/setup`);
        const outS = { ok: true, stopped: true, world: apiS.world, via: stopped.via, idle: !!(down && down.active === false) };
        console.log(JSON.stringify(outS));
        return outS;
      }
      case "backup": {
        const w = WORLD || rest[0] || null;
        if (!w) {
          console.error("ERR: backup needs --world <id>");
          process.exit(1);
        }
        const apiB = await fetchApiStatus();
        if (apiB && apiB.active) {
          console.error(
            `ERR: cannot backup while world "${apiB.world}" is running (LevelDB lock). foundry-qa stop first.`
          );
          process.exit(1);
        }
        const setup = await recoverToSetup();
        if (!setup.ok) {
          console.error("ERR: backup cannot reach /setup: " + (setup.err || "?"));
          process.exit(1);
        }
        const drift = worldVersionDrift(w);
        if (drift) {
          console.log(
            "backup-target: " + w + " system=" + drift.system +
            " world=" + drift.worldSystem + " installed=" + drift.installedSystem +
            (drift.systemChanged ? " CHANGED" : " same")
          );
        }
        const backed = await protocolBackup(w);
        if (!backed.ok) {
          console.error("ERR: backup failed: " + (backed.err || JSON.stringify(backed)));
          process.exit(1);
        }
        console.log(JSON.stringify({ ok: true, world: w, drift }));
        return backed;
      }
      case "eval": {
        await ensureInGame();
        const expr = rest.join(" ");
        if (!expr.trim()) {
          console.error("ERR: eval needs an expression");
          process.exit(1);
        }
        let result;
        try {
          result = await evalJs(expr, /\bawait\b|\bPromise\b|\.then\s*\(/.test(expr));
        } catch (err) {
          console.error("ERR: eval " + err.message);
          process.exit(1);
        }
        const out = typeof result === "string" ? result : JSON.stringify(result);
        console.log(out);
        return out;
      }
      case "eval-file": {
        await ensureInGame();
        const fp = resolveExisting(rest[0]);
        if (!fp) {
          console.error("ERR: eval-file needs an existing path (tried Win11 and WSL forms): " + (rest[0] || ""));
          process.exit(1);
        }
        let src = fs.readFileSync(fp, "utf8").trim();
        // Strip leading block/line comments so "(async () => {" files are detected.
        src = src
          .replace(/^\/\*[\s\S]*?\*\/\s*/, "")
          .replace(/^(?:\/\/[^\n]*\n\s*)+/, "")
          .trim();
        if (
          !src.startsWith("(") &&
          !src.startsWith("async") &&
          !src.startsWith("function")
        ) {
          src = `(async()=>{\n${src}\n})()`;
        }
        let result;
        try {
          result = await evalJs(src, true);
        } catch (err) {
          console.error("ERR: eval-file " + err.message);
          process.exit(1);
        }
        const out = typeof result === "string" ? result : JSON.stringify(result);
        console.log(out);
        return out;
      }
      case "status": {
        await sanitizeBodyClass();
        const st = await evalJs(`(function(){
          var b = document.body && document.body.className || "";
          var ready = typeof game !== "undefined" && !!game.ready;
          var sys = ready ? (game.system && game.system.id) : null;
          var ver = ready ? (game.system && game.system.version) : null;
          var world = ready ? (game.world && game.world.id) : null;
          var bad = b.includes("game?");
          return JSON.stringify({url: location.href, ready: ready, body: b, badBody: bad, system: sys, version: ver, world: world});
        })()`);
        console.log(st);
        const parsed = JSON.parse(String(st) || "{}");
        if (WORLD && parsed.world && parsed.world !== WORLD) {
          console.error(
            `WARN: in world "${parsed.world}" but --world/FVTT_WORLD="${WORLD}"`
          );
        }
        if (String(st).includes('"badBody":true')) {
          console.error("ERR: body class corrupted — run: foundry-qa reload");
          process.exit(2);
        }
        return st;
      }
      case "open": {
        // open actor|item <nameOrId>
        await ensureInGame();
        const kind = (rest[0] || "").toLowerCase();
        const key = rest.slice(1).join(" ").trim();
        if (!["actor", "item"].includes(kind) || !key) {
          console.error("Usage: foundry-qa open actor|item <nameOrId>");
          process.exit(1);
        }
        const expr = `(async function(){
          const kind = ${JSON.stringify(kind)};
          const key = ${JSON.stringify(key)};
          const coll = kind === "actor" ? game.actors : game.items;
          let doc = coll.get(key) || coll.getName(key) || coll.find(d => d.name === key);
          if (!doc) doc = coll.find(d => String(d.name||"").toLowerCase().includes(key.toLowerCase()));
          if (!doc) return JSON.stringify({ok:false, err:"not found", kind:kind, key:key});
          await doc.sheet.render({force:true});
          await new Promise(r => setTimeout(r, 600));
          const el = doc.sheet.element;
          const r = el ? el.getBoundingClientRect() : null;
          const title = el && el.querySelector(".window-title");
          return JSON.stringify({
            ok: true,
            id: doc.id,
            name: doc.name,
            type: doc.type,
            title: title ? title.textContent : null,
            cls: el ? el.className : null,
            w: r ? Math.round(r.width) : null,
            h: r ? Math.round(r.height) : null
          });
        })()`;
        const result = await evalJs(expr, true);
        console.log(typeof result === "string" ? result : JSON.stringify(result));
        return result;
      }
      case "click-entry": {
        // click-entry items|actors <name> — v14 directory: click .entry-name anchor
        await ensureInGame();
        const tab = (rest[0] || "").toLowerCase(); // items|actors
        const name = rest.slice(1).join(" ").trim();
        if (!name) {
          console.error("Usage: foundry-qa click-entry items|actors <name>");
          process.exit(1);
        }
        const expr = `(async function(){
          const want = ${JSON.stringify(name)}.toLowerCase();
          const tabHint = ${JSON.stringify(tab)};
          // Prefer sidebar directory entries
          const roots = [];
          if (tabHint === "items" || !tabHint) {
            const t = document.querySelector("#items, .directory#items, #sidebar #items");
            if (t) roots.push(t);
          }
          if (tabHint === "actors" || !tabHint) {
            const t = document.querySelector("#actors, .directory#actors, #sidebar #actors");
            if (t) roots.push(t);
          }
          if (!roots.length) roots.push(document);
          let anchor = null;
          for (const root of roots) {
            const names = root.querySelectorAll("a.entry-name, .entry-name a, a[data-action=activateEntry]");
            for (const a of names) {
              const t = (a.textContent || "").trim().toLowerCase();
              if (t === want || t.includes(want)) { anchor = a; break; }
            }
            if (anchor) break;
          }
          if (!anchor) return JSON.stringify({ok:false, err:"entry not found", name:${JSON.stringify(name)}});
          anchor.click();
          await new Promise(r => setTimeout(r, 700));
          const apps = [...document.querySelectorAll(".application.sheet")].map(e => e.className);
          return JSON.stringify({ok:true, clicked: (anchor.textContent||"").trim(), apps: apps.slice(-3)});
        })()`;
        const result = await evalJs(expr, true);
        console.log(typeof result === "string" ? result : JSON.stringify(result));
        return result;
      }
      case "sync": {
        // rsync package → live. src/dst come from explicit args or
        // FVTT_SYNC_SRC / FVTT_SYNC_DST — never baked defaults.
        const srcArg = rest[0] || SYNC_SRC;
        const dstArg = rest[1] || SYNC_DST;
        if (!srcArg || !dstArg) {
          console.error(
            "ERR: sync needs src and dst. Pass both args or set " +
              "FVTT_SYNC_SRC and FVTT_SYNC_DST."
          );
          process.exit(1);
        }
        const src = path.resolve(srcArg);
        const dst = path.resolve(dstArg);
        if (!fs.existsSync(src)) {
          console.error("ERR: sync src missing: " + src);
          process.exit(1);
        }
        fs.mkdirSync(dst, { recursive: true });
        execFileSync(
          "rsync",
          [
            "-a",
            "--delete",
            "--exclude",
            ".git",
            "--exclude",
            "node_modules",
            "--exclude",
            ".github",
            src.endsWith("/") ? src : src + "/",
            dst.endsWith("/") ? dst : dst + "/",
          ],
          { stdio: "inherit" }
        );
        console.log("live synced: " + src + " -> " + dst);
        console.log("next: hard-F5 for CSS/HBS; restart foundry14 for JS/manifest");
        return { src, dst };
      }
      case "shot": {
        await ensureInGame();
        const path = rest[0] || defaultShotPath();
        await send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await sleep(500);
        const shot = await send("Page.captureScreenshot", { format: "png" });
        if (shot.data) {
          fs.writeFileSync(path, Buffer.from(shot.data, "base64"));
          console.log("saved: " + path);
        }
        return path;
      }
      case "console": {
        await ensureInGame();
        const n = parseInt(rest[0] || "20", 10);
        consoleLog.slice(-n).forEach((l) => console.log(l));
        console.log("\n-- total lines: " + consoleLog.length);
        return consoleLog.slice(-n);
      }
      case "reload": {
        // Clean /game navigation — never use ?query (corrupts body.game).
        // Then converge through the recovery state machine: if the reload
        // lands on setup (session loss), migration (version change), or
        // join, the same loop carries it to a ready world.
        await navigate(`${FVTT}/game`);
        await sleep(2000);
        await sanitizeBodyClass();
        const done = await recoverToGame();
        const st = await evalJs(
          "JSON.stringify({url: location.href, ready: typeof game !== 'undefined' && !!game.ready, world: (typeof game !== 'undefined' && game.world && game.world.id) || null, body: document.body && document.body.className})"
        );
        console.log("reloaded: " + st);
        return st;
      }
      case "side": {
        const out = {
          host: hostSide(),
          cdp: `127.0.0.1:${CDP_PORT}`,
          fvtt: FVTT,
          worldsDir: worldsDir(),
          node: process.execPath,
        };
        console.log(JSON.stringify(out));
        return out;
      }
      case "wait": {
        const ms = Math.min(parseInt(rest[0] || "1000", 10) || 1000, 60000);
        await sleep(ms);
        console.log("waited " + ms + "ms");
        return ms;
      }
      default:
        console.log(
          "Usage: foundry-qa <launch|join|stop|backup|reload|status|worlds|side|wait|eval|eval-file|shot|console|open|click-entry|sync|chain>\n" +
            "  foundry-qa chain --world <id> --launch --eval-file /tmp/t.js --shot /tmp/x.png --reload\n" +
            "  foundry-qa join --user Gamemaster_QA\n" +
            "  foundry-qa stop            # POST shutdown, back to /setup\n" +
            "  foundry-qa backup --world <id>  # stopped world only\n" +
            "  foundry-qa worlds          # list world ids\n" +
            "  foundry-qa sync <src> <dst>  # rsync package → live (or FVTT_SYNC_SRC/DST)\n" +
            "  World: --world <id> > FVTT_WORLD > auto-detect > error with list\n" +
            "  User: --user <name> > FVTT_USER > FVTT_GM_USER > Gamemaster_QA\n" +
            "  Protocol HTTP first; DOM click is fallback. Prefer chain."
        );
        return null;
    }
  }

  // chain: multi-step one CDP session
  if (cmd === "chain") {
    const steps = [];
    const raw = cmdArgs.slice(1);
    // Support shell-style: launch && eval:code && shot:/path
    const flat = raw.join(" ").split(/\s*&&\s*/).filter(Boolean);
    if (flat.length > 1 && raw.every((a) => !a.startsWith("--"))) {
      for (const piece of flat) {
        if (piece.startsWith("eval-file:")) steps.push({ name: "eval-file", rest: [piece.slice(10)] });
        else if (piece.startsWith("eval:")) steps.push({ name: "eval", rest: [piece.slice(5)] });
        else if (piece.startsWith("shot:")) steps.push({ name: "shot", rest: [piece.slice(5)] });
        else if (piece.startsWith("wait:")) steps.push({ name: "wait", rest: [piece.slice(5)] });
        else if (piece.startsWith("console:")) steps.push({ name: "console", rest: [piece.slice(8)] });
        else if (piece.startsWith("open:")) {
          const bits = piece.slice(5).trim().split(/\s+/);
          steps.push({ name: "open", rest: bits });
        } else if (piece.startsWith("sync")) steps.push({ name: "sync", rest: piece.split(/\s+/).slice(1) });
        else steps.push({ name: piece.trim().split(/\s+/)[0], rest: piece.trim().split(/\s+/).slice(1) });
      }
    } else {
      let i = 0;
      while (i < raw.length) {
        const a = raw[i];
        if (a === "--eval" || a === "-e") {
          steps.push({ name: "eval", rest: [raw[i + 1] || ""] });
          i += 2;
        } else if (a === "--eval-file" || a === "-f") {
          steps.push({ name: "eval-file", rest: [raw[i + 1] || ""] });
          i += 2;
        } else if (a === "--shot" || a === "-s") {
          steps.push({ name: "shot", rest: [raw[i + 1] || "/tmp/foundry-shot.png"] });
          i += 2;
        } else if (a === "--reload") {
          steps.push({ name: "reload", rest: [] });
          i += 1;
        } else if (a === "--wait" || a === "-w") {
          steps.push({ name: "wait", rest: [raw[i + 1] || "1000"] });
          i += 2;
        } else if (a === "--console") {
          steps.push({ name: "console", rest: [raw[i + 1] || "20"] });
          i += 2;
        } else if (a === "--status") {
          steps.push({ name: "status", rest: [] });
          i += 1;
        } else if (a === "--sync") {
          const r = [];
          if (raw[i + 1] && !raw[i + 1].startsWith("--")) {
            r.push(raw[++i]);
            if (raw[i + 1] && !raw[i + 1].startsWith("--")) r.push(raw[++i]);
          }
          steps.push({ name: "sync", rest: r });
          i += 1;
        } else if (a === "--open") {
          // --open actor Name With Spaces  → until next --flag
          const r = [];
          i += 1;
          while (i < raw.length && !raw[i].startsWith("--")) {
            r.push(raw[i]);
            i += 1;
          }
          steps.push({ name: "open", rest: r });
        } else if (a === "--click-entry") {
          const r = [];
          i += 1;
          while (i < raw.length && !raw[i].startsWith("--")) {
            r.push(raw[i]);
            i += 1;
          }
          steps.push({ name: "click-entry", rest: r });
        } else if (a === "--world" || a === "--user") {
          // consumed at module scope; skip flag + value
          i += 2;
        } else if (a === "--launch" || a === "launch") {
          steps.push({ name: "launch", rest: [] });
          i += 1;
        } else if (a === "--join" || a === "join") {
          steps.push({ name: "join", rest: [] });
          i += 1;
        } else if (a === "--stop" || a === "stop") {
          steps.push({ name: "stop", rest: [] });
          i += 1;
        } else if (a === "--backup" || a === "backup") {
          steps.push({ name: "backup", rest: [] });
          i += 1;
        } else if (a.startsWith("eval:")) {
          steps.push({ name: "eval", rest: [a.slice(5)] });
          i += 1;
        } else {
          // bare command name
          steps.push({ name: a, rest: [] });
          i += 1;
        }
      }
    }
    if (!steps.length) {
      console.error("chain: no steps");
      process.exit(1);
    }
    console.log("chain: " + steps.map((s) => s.name).join(" -> "));
    const results = [];
    for (let si = 0; si < steps.length; si++) {
      const s = steps[si];
      console.log(`\n[${si + 1}/${steps.length}] ${s.name}`);
      const r = await runOne(s.name, s.rest);
      results.push({ step: s.name, ok: true, result: r });
    }
    console.log("\nchain done: " + results.length + " steps");
  } else {
    await runOne(cmd, cmdArgs.slice(1));
  }

  ws.close();
  process.exit(0);
}

main().catch((e) => {
  console.error("ERR", e);
  process.exit(1);
});
