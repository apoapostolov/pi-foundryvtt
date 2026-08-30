import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = join(here, "..");

export const HEX = "⬡";
export const DOT = "·";

export function isWsl(): boolean {
	if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
	if (process.platform === "win32") return false;
	return process.platform === "linux";
}

export function fvttUrl(): string {
	return process.env.FVTT_URL || "http://127.0.0.1:30000";
}

export function cdpOrigin(): string {
	const port = process.env.FVTT_CDP_PORT || "9333";
	return `http://127.0.0.1:${port}`;
}

export function helperOrigin(): string {
	const port = process.env.FVTT_HELPER_PORT || "9332";
	return `http://127.0.0.1:${port}`;
}

export function helperVbs(): string {
	return process.env.FVTT_HELPER_VBS || "C:\\Users\\Public\\FoundryCdpAgent.vbs";
}

export function helperPs1(): string {
	return process.env.FVTT_HELPER_PS1 || "C:\\Users\\Public\\foundry-cdp-agent.ps1";
}

export function launchPs1(): string {
	return process.env.FVTT_LAUNCH_PS1 || "C:\\Users\\Public\\launch-chrome-cdp-logon.ps1";
}

export function qaWinCmd(): string {
	return process.env.FVTT_QA_WIN_CMD || "C:\\Users\\Public\\foundry-qa-win.cmd";
}

export function qaScript(): string {
	if (process.env.FVTT_QA_SCRIPT) return process.env.FVTT_QA_SCRIPT;
	const hermes = join(homedir(), ".hermes", "scripts", "foundry-qa.mjs");
	if (existsSync(hermes)) return hermes;
	return join(PKG_ROOT, "scripts", "foundry-qa.mjs");
}

export function liveSyncScript(): string {
	if (process.env.FVTT_LIVE_SYNC) return process.env.FVTT_LIVE_SYNC;
	const hermes = join(
		homedir(),
		".hermes",
		"skills",
		"foundry",
		"foundry-live-sync",
		"scripts",
		"live_sync.py",
	);
	if (existsSync(hermes)) return hermes;
	return join(PKG_ROOT, "scripts", "live_sync.py");
}

export function packScript(): string {
	if (process.env.FVTT_PACK_SCRIPT) return process.env.FVTT_PACK_SCRIPT;
	return join(
		homedir(),
		".hermes",
		"skills",
		"foundry",
		"foundry-session-core",
		"scripts",
		"pack.py",
	);
}

export function pythonBin(): string {
	return process.platform === "win32" ? "python" : "python3";
}
