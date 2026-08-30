import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { DOT, fvttUrl, helperOrigin, HEX } from "./config.ts";
import { cdpStatus, ensureChrome, foundryUp, helperHealth } from "./cdp.ts";
import { runQa } from "./qa.ts";

let lastHeader = `${HEX} Foundry`;

type LiveGame = {
	ready: boolean;
	version: string;
	worldTitle: string;
	worldId: string;
	user: string;
};

function beautifyWorld(title: string, id: string): string {
	const named = title.trim();
	if (named && named !== id) return named;
	const src = named || id.trim();
	if (!src) return "";
	return src
		.replace(/[-_]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\b[a-zA-Z]/g, (c) => c.toUpperCase());
}

function formatHeader(game: LiveGame | null): string {
	const version = (game?.version || "14").replace(/^v/i, "");
	const parts = [`${HEX} Foundry v${version}`];
	const world = beautifyWorld(game?.worldTitle || "", game?.worldId || "");
	if (world) parts.push(world);
	if (game?.user) parts.push(game.user);
	return parts.join(` ${DOT} `);
}

function textResult(obj: unknown) {
	const body = typeof obj === "string" ? obj : JSON.stringify(obj, null, 2);
	return { content: [{ type: "text" as const, text: body }] };
}

export default function registerSession(pi: ExtensionAPI): void {
	const headed = (obj: unknown) => textResult(obj);

	pi.registerTool({
		name: "foundry_use",
		label: "Foundry Use",
		description:
			"Foundry QA: Windows Chrome CDP, admin auth, launch/join/stop a named world, eval, modules, shots. Never CUA or WSL Chrome. Never pick a world yourself.",
		promptSnippet:
			"foundry_use load needs world=. foundry_cdp is helper/Chrome only. Pass world= on eval/reload/stop after a reboot.",
		promptGuidelines: [
			"Foundry login/world load goes through foundry_use, never computer_use/CUA.",
			"Join prefers Gamemaster_QA (empty password), then Gamemaster.",
			"Admin password is FVTT_ADMIN_PW for /auth only. Do not type it into join.",
			"If CDP is down, chrome/load starts the Windows helper. Do not ask for the .ps1 unless the helper is dead.",
		],
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("status"),
				Type.Literal("chrome"),
				Type.Literal("load"),
				Type.Literal("join"),
				Type.Literal("stop"),
				Type.Literal("reload"),
				Type.Literal("backup"),
				Type.Literal("worlds"),
				Type.Literal("eval"),
				Type.Literal("console"),
				Type.Literal("shot"),
				Type.Literal("modules"),
			], {
				description:
					"status, chrome, load, join, stop, reload, backup, worlds, eval, console, shot, modules",
			}),
			world: Type.Optional(Type.String({
				description: "World id. Required for load. Pass on eval/reload/stop so recover cannot join another world.",
			})),
			expr: Type.Optional(Type.String({
				description: "JS for eval. Must return a value.",
			})),
			user: Type.Optional(Type.String({
				description: "Join user. Default Gamemaster_QA then Gamemaster.",
			})),
			module: Type.Optional(Type.String({
				description: "Module id for action=modules.",
			})),
			enabled: Type.Optional(Type.Boolean({
				description: "Enable or disable module. Omit to list.",
			})),
			path: Type.Optional(Type.String({
				description: "Screenshot path for action=shot.",
			})),
			lines: Type.Optional(Type.Number({
				description: "Console line count for action=console.",
			})),
		}),
		renderCall(_args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(theme.fg("toolTitle", theme.bold(lastHeader)));
			return text;
		},
		async execute(_id, params, signal) {
			const action = params.action;
			const world = (params.world || process.env.FVTT_WORLD || "").trim();
			const withWorld = (args: string[]) => (world ? ["--world", world, ...args] : args);
			const qa = (args: string[], timeout = 180000) => runQa(args, timeout, signal ?? undefined);

			if (action === "status") {
				const [cdp, helper, fvtt] = await Promise.all([
					cdpStatus(),
					helperHealth(),
					foundryUp(),
				]);
				lastHeader = formatHeader(null);
				return headed({
					helper: { up: helper, url: `${helperOrigin()}/health` },
					cdp,
					foundry: { up: fvtt, url: fvttUrl() },
					join: { prefer: ["Gamemaster_QA", "Gamemaster"], qaPassword: "none" },
				});
			}

			if (action === "chrome") {
				const chrome = await ensureChrome();
				lastHeader = `${HEX} Foundry ${DOT} CDP ${chrome.up ? "up" : "down"}`;
				return headed(chrome);
			}

			if (action === "worlds") {
				const chrome = await ensureChrome();
				if (!chrome.up && chrome.chrome !== "already") {
					return headed({ error: "CDP down", chrome });
				}
				return headed({ chrome, worlds: await qa(["worlds"], 30000) });
			}

			if (action === "eval") {
				if (!params.expr?.trim()) return headed({ error: "eval requires expr" });
				return headed(await qa(withWorld(["eval", params.expr]), 60000));
			}

			if (action === "console") {
				const n = params.lines && params.lines > 0 ? String(params.lines) : "40";
				return headed(await qa(withWorld(["console", n]), 30000));
			}

			if (action === "shot") {
				const args = ["shot"];
				if (params.path?.trim()) args.push(params.path.trim());
				return headed(await qa(withWorld(args), 30000));
			}

			if (action === "backup") {
				if (!world) return headed({ error: "backup requires world" });
				return headed(await qa(["--world", world, "backup"], 120000));
			}

			if (action === "stop") {
				if (!world) return headed({ error: "stop requires world" });
				return headed(await qa(["--world", world, "stop"], 60000));
			}

			if (action === "join") {
				if (!world) return headed({ error: "join requires world" });
				const args = ["--world", world, "join"];
				if (params.user?.trim()) args.push("--user", params.user.trim());
				const chrome = await ensureChrome();
				if (!chrome.up && chrome.chrome !== "already") {
					return headed({ error: "CDP down", chrome });
				}
				return headed({ chrome, join: await qa(args, 120000) });
			}

			if (action === "reload") {
				if (!world) return headed({ error: "reload requires world" });
				const chrome = await ensureChrome();
				if (!chrome.up && chrome.chrome !== "already") {
					return headed({ error: "CDP down", chrome });
				}
				return headed({
					chrome,
					reload: await qa(["chain", "--world", world, "--reload", "--launch", "--status"], 180000),
				});
			}

			if (action === "modules") {
				if (!world) return headed({ error: "modules requires world" });
				const chrome = await ensureChrome();
				if (!chrome.up && chrome.chrome !== "already") {
					return headed({ error: "CDP down", chrome });
				}
				const id = params.module?.trim();
				let expr: string;
				if (!id) {
					expr = `(function(){var m=game.modules;var out=[];for(var [k,v] of m){out.push({id:k,active:!!v.active,title:v.title||k});}return JSON.stringify(out);})()`;
				} else if (typeof params.enabled === "boolean") {
					const on = params.enabled ? "true" : "false";
					expr = `(async function(){var cfg=foundry.utils.duplicate(game.settings.get("core","moduleConfiguration"));cfg[${JSON.stringify(id)}]=${on};await game.settings.set("core","moduleConfiguration",cfg);return JSON.stringify({id:${JSON.stringify(id)},enabled:${on},active:!!game.modules.get(${JSON.stringify(id)})?.active,needsReload:true});})()`;
				} else {
					expr = `(function(){var m=game.modules.get(${JSON.stringify(id)});return JSON.stringify(m?{id:m.id,active:!!m.active,title:m.title}:{error:"missing"});})()`;
				}
				const out = await qa(["--world", world, "eval", expr], 60000);
				if (typeof params.enabled === "boolean") {
					const reload = await qa(["chain", "--world", world, "--reload", "--launch", "--status"], 180000);
					return headed({ chrome, set: out, reload });
				}
				return headed({ chrome, modules: out });
			}

			if (!world) {
				return headed({ error: "load requires world. Pass world= explicitly." });
			}
			const chrome = await ensureChrome();
			if (!(chrome as { up?: boolean }).up && chrome.chrome !== "already") {
				return headed({ error: "CDP down; cannot load world", chrome });
			}
			const launch = await qa(
				[
					"chain",
					"--world",
					world,
					"--launch",
					"--status",
					"--eval",
					"(function(){return JSON.stringify({ready:!!game.ready,world:game.world&&game.world.id,user:game.user&&game.user.name,isGM:!!(game.user&&game.user.isGM)});})()",
				],
				180000,
			);
			lastHeader = `${HEX} Foundry ${DOT} ${world}`;
			return headed({ chrome, world, launch });
		},
	});

	const loadHandler = async (args: string, ctx: { ui: { notify: (m: string, t?: "info" | "warning" | "error") => void } }) => {
		const world = (args || "").trim() || process.env.FVTT_WORLD || "";
		if (!world) {
			ctx.ui.notify("Usage: /foundry <world-id>", "warning");
			return;
		}
		ctx.ui.notify(`Loading Foundry world ${world}…`, "info");
		pi.sendUserMessage(
			`Load Foundry world "${world}" now. Call foundry_use with action=load and world=${world}. Do not use CUA.`,
		);
	};

	pi.registerCommand("foundry", {
		description: "Load a Foundry world. Usage: /foundry <world-id>",
		handler: loadHandler,
	});
	pi.registerCommand("foundry-load", {
		description: "Alias of /foundry <world-id>",
		handler: loadHandler,
	});
	pi.registerCommand("foundry-cdp", {
		description: "Start Windows Chrome CDP via the foundry-cdp helper",
		handler: async (_args, ctx) => {
			ctx.ui.notify("Ensuring Chrome CDP…", "info");
			const r = await ensureChrome();
			const ok = !!(r as { up?: boolean }).up || r.chrome === "already" || r.chrome === "launched";
			ctx.ui.notify(ok ? "Chrome CDP up" : String((r as { error?: string }).error || "CDP failed"), ok ? "info" : "error");
		},
	});
	pi.registerCommand("foundry-status", {
		description: "Foundry CDP + helper + server status",
		handler: async (_args, ctx) => {
			const [cdp, helper, fvtt] = await Promise.all([cdpStatus(), helperHealth(), foundryUp()]);
			ctx.ui.notify(`helper ${helper ? "up" : "down"} · cdp ${cdp.up ? "up" : "down"} · foundry ${fvtt ? "up" : "down"}`, "info");
		},
	});
	pi.registerCommand("foundry-stop", {
		description: "Stop the named world. Usage: /foundry-stop <world-id>",
		handler: async (args, ctx) => {
			const world = (args || "").trim();
			if (!world) {
				ctx.ui.notify("Usage: /foundry-stop <world-id>", "warning");
				return;
			}
			pi.sendUserMessage(`Call foundry_use with action=stop and world=${world}.`);
		},
	});
	pi.registerCommand("foundry-reload", {
		description: "Reload the named world. Usage: /foundry-reload <world-id>",
		handler: async (args, ctx) => {
			const world = (args || "").trim();
			if (!world) {
				ctx.ui.notify("Usage: /foundry-reload <world-id>", "warning");
				return;
			}
			pi.sendUserMessage(`Call foundry_use with action=reload and world=${world}.`);
		},
	});
}
