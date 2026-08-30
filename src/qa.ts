import { isWsl, qaScript, qaWinCmd } from "./config.ts";
import { spawnWin } from "./win.ts";

export function foundryQa(): { cmd: string; prefix: string[] } {
	if (isWsl()) {
		return { cmd: "cmd.exe", prefix: ["/c", qaWinCmd()] };
	}
	if (process.platform === "win32") {
		return { cmd: qaWinCmd(), prefix: [] };
	}
	return { cmd: "node", prefix: [qaScript()] };
}

export function runQa(args: string[], timeout = 180000, signal?: AbortSignal) {
	const qa = foundryQa();
	return spawnWin(qa.cmd, [...qa.prefix, ...args], timeout, signal);
}
