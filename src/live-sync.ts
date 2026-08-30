import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { DOT, HEX, liveSyncScript, pythonBin } from "./config.ts";

let lastHeader = `${HEX} live-sync`;

type SyncRec = { rel?: string; bytes?: number; md5?: string; error?: string };
type SyncReport = {
	ok?: boolean;
	src?: string;
	dest?: string;
	copied?: SyncRec[];
	failed?: SyncRec[];
	removed?: string[];
	count?: number;
};

function textResult(obj: unknown, isError = false) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
		isError,
	};
}

function afterHint(copied: SyncRec[]): string {
	const rels = copied.map((c) => c.rel || "");
	if (rels.some((r) => /\.(m?js|json)$/i.test(r))) return "world reload";
	if (rels.some((r) => /\.css$/i.test(r))) return "hard F5 (unregister SW if ghost)";
	return "Foundry rescan if this is a new folder";
}

function setHeader(label: string, count?: number): string {
	const bits = [`${HEX} live-sync`, label];
	if (typeof count === "number") bits.push(String(count));
	lastHeader = bits.join(` ${DOT} `);
	return lastHeader;
}

export default function registerLiveSync(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "foundry_live_sync",
		label: "Foundry Live Sync",
		description:
			"Copy a Foundry module checkout into Data/modules/<id> with a size+md5 gate. Use this instead of cp or rsync --delete. Empty dest is a fail. deleteExtra is off unless asked to prune.",
		promptSnippet:
			"Use foundry_live_sync to put a checkout on the live Foundry instance. Never raw cp / rsync --delete into Data/modules.",
		promptGuidelines: [
			"Checkout → Data/modules goes through foundry_live_sync, never bash cp or rsync --delete.",
			"Pass src as the git checkout. Omit dest unless you must override Data/modules/<id>.",
			"files= relative paths for a partial sync. Omit files for the default allowlist. full=true is the whole tree minus never-copy.",
			"deleteExtra is off by default. Do not set it unless asked to prune dest files.",
			"JS / .mjs / module.json: world reload. CSS only: hard F5.",
		],
		parameters: Type.Object({
			src: Type.String({ description: "Module checkout path." }),
			dest: Type.Optional(Type.String({ description: "Override Data/modules/<id>." })),
			files: Type.Optional(Type.Array(Type.String(), { description: "Relative file or dir paths only." })),
			full: Type.Optional(Type.Boolean({ description: "Copy whole tree minus never-copy. Default false." })),
			deleteExtra: Type.Optional(Type.Boolean({ description: "Remove dest files not in this sync set. Default false." })),
			dryRun: Type.Optional(Type.Boolean({ description: "List only. Default false." })),
		}),
		executionMode: "sequential",
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const src = typeof args.src === "string" ? basename(args.src.replace(/[\\/]+$/, "")) : "";
			const n = Array.isArray(args.files) ? args.files.length : undefined;
			text.setText(theme.fg("toolTitle", theme.bold(setHeader(src || "module", n))));
			return text;
		},
		async execute(_id, params, signal) {
			const src = (params.src || "").trim();
			if (!src) {
				setHeader("missing-src");
				return textResult({ error: "src is required" }, true);
			}
			const script = liveSyncScript();
			if (!existsSync(script)) {
				setHeader("no-script");
				return textResult({ error: "live_sync.py missing", script }, true);
			}
			const args = [script, src, "--json"];
			if (params.dest?.trim()) args.push("--dest", params.dest.trim());
			if (params.full) args.push("--full");
			if (params.deleteExtra) args.push("--delete");
			if (params.dryRun) args.push("--dry-run");
			for (const f of params.files || []) {
				const rel = f.trim();
				if (rel) args.push("--files", rel);
			}
			const r = await pi.exec(pythonBin(), args, { timeout: 60000, signal: signal ?? undefined });
			const stdout = (r.stdout || "").trim();
			const stderr = (r.stderr || "").trim();
			let report: SyncReport | null = null;
			if (stdout) {
				try {
					report = JSON.parse(stdout) as SyncReport;
				} catch {
					report = null;
				}
			}
			if (!report) {
				setHeader(basename(src), 0);
				return textResult({ error: "live_sync.py did not return JSON", code: r.code, stdout, stderr }, true);
			}
			const copied = Array.isArray(report.copied) ? report.copied : [];
			const failed = Array.isArray(report.failed) ? report.failed : [];
			const destName = report.dest ? basename(report.dest) : basename(src);
			setHeader(destName, report.count ?? copied.length);
			const empty = !params.dryRun && copied.length === 0 && failed.length === 0;
			const ok = !!report.ok && r.code === 0 && !empty;
			return textResult({
				ok,
				src: report.src,
				dest: report.dest,
				count: report.count ?? copied.length,
				failed,
				removed: report.removed || [],
				files: copied.map((c) => c.rel).filter(Boolean),
				next: ok ? afterHint(copied) : undefined,
				error: empty ? "copied 0 files; dest unchanged" : undefined,
				stderr: stderr || undefined,
			}, !ok);
		},
	});

	const syncHandler = async (
		raw: string,
		ctx: { cwd: string; ui: { notify: (m: string, t?: "info" | "warning" | "error") => void } },
	) => {
		const src = (raw || "").trim() || ctx.cwd;
		ctx.ui.notify(`Live-sync ${src}…`, "info");
		pi.sendUserMessage(
			`Sync Foundry checkout to Data/modules now. Call foundry_live_sync with src=${src}. Do not use cp or rsync.`,
		);
	};

	pi.registerCommand("live-sync", {
		description: "Copy a Foundry checkout into Data/modules. Usage: /live-sync [checkout]",
		handler: syncHandler,
	});
	pi.registerCommand("foundry-live-sync", {
		description: "Alias of /live-sync [checkout]",
		handler: syncHandler,
	});
}
