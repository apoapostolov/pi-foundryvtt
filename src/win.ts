import { existsSync, readFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { isWsl } from "./config.ts";

export function interopEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	if (!isWsl()) return env;
	const picks: string[] = [];
	try {
		const marker = readFileSync("/run/user/1000/wsl-interop-live", "utf8").trim();
		if (marker) picks.push(marker);
	} catch {
		/* ignore */
	}
	picks.push("/run/WSL/1_interop", "/run/WSL/2_interop");
	try {
		for (const name of readdirSync("/run/WSL")) {
			if (name.endsWith("_interop")) picks.push(`/run/WSL/${name}`);
		}
	} catch {
		/* ignore */
	}
	if (process.env.WSL_INTEROP) picks.push(process.env.WSL_INTEROP);
	const sock = picks.find((p) => existsSync(p));
	if (sock) env.WSL_INTEROP = sock;
	return env;
}

export function winCmd(
	command: string,
	timeoutMs = 8000,
): Promise<{ stdout: string; code: number }> {
	return new Promise((resolve) => {
		const child = spawn("cmd.exe", ["/c", command], {
			env: interopEnv(),
			windowsHide: true,
		});
		let stdout = "";
		const timer = setTimeout(() => {
			child.kill();
			resolve({ stdout, code: 1 });
		}, timeoutMs);
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ stdout, code: code ?? 1 });
		});
		child.on("error", () => {
			clearTimeout(timer);
			resolve({ stdout, code: 1 });
		});
	});
}

export async function getJson(url: string, timeoutMs = 2500): Promise<unknown | null> {
	try {
		const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
		if (res.ok) return await res.json();
	} catch {
		/* WSL loopback can miss Windows Chrome */
	}
	if (!isWsl()) return null;
	const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
	const r = await winCmd(`curl.exe -s -m ${timeoutSec} ${url}`, timeoutMs + 2000);
	if (r.code !== 0 || !r.stdout.trim()) return null;
	try {
		return JSON.parse(r.stdout);
	} catch {
		return null;
	}
}

export function spawnWin(cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal) {
	return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
		const child = spawn(cmd, args, { env: interopEnv(), windowsHide: true });
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill();
			resolve({ code: 1, stdout: stdout.trim(), stderr: stderr.trim() || "timeout" });
		}, timeoutMs);
		const onAbort = () => child.kill();
		signal?.addEventListener("abort", onAbort);
		child.stdout?.on("data", (d) => {
			stdout += String(d);
		});
		child.stderr?.on("data", (d) => {
			stderr += String(d);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve({ code: 1, stdout: stdout.trim(), stderr: err.message });
		});
	});
}
