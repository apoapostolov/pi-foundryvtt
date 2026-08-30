import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { cdpOrigin, DOT, fvttUrl, helperOrigin, helperVbs, HEX, launchPs1 } from "./config.ts";
import { getJson, winCmd } from "./win.ts";

let lastHeader = `${HEX} foundry-cdp`;

export async function cdpStatus(): Promise<{ up: boolean; browser?: string; pages?: number }> {
	const origin = cdpOrigin();
	const v = (await getJson(`${origin}/json/version`)) as { Browser?: string } | null;
	if (!v) return { up: false };
	const list = (await getJson(`${origin}/json/list`)) as Array<{ type?: string }> | null;
	const pages = Array.isArray(list) ? list.filter((t) => t.type === "page").length : undefined;
	return { up: true, browser: v.Browser, pages };
}

export async function helperHealth(): Promise<boolean> {
	const h = (await getJson(`${helperOrigin()}/health`, 1500)) as { ok?: boolean } | null;
	return !!h?.ok;
}

export async function foundryUp(): Promise<boolean> {
	try {
		const r = await fetch(fvttUrl(), { redirect: "manual", signal: AbortSignal.timeout(2000) });
		return r.status > 0;
	} catch {
		return false;
	}
}

export async function ensureHelper(): Promise<{ helper: boolean; started: boolean; error?: string }> {
	if (await helperHealth()) return { helper: true, started: false };
	await winCmd(`start "" wscript.exe //B "${helperVbs()}"`, 4000);
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setTimeout(r, 400));
		if (await helperHealth()) return { helper: true, started: true };
	}
	return {
		helper: false,
		started: false,
		error: `foundry-cdp helper ${helperOrigin()} is down. Start ${helperVbs()}.`,
	};
}

export async function ensureChrome(): Promise<Record<string, unknown>> {
	const before = await cdpStatus();
	if (before.up) return { chrome: "already", ...before };

	const helper = await ensureHelper();
	if (helper.helper) {
		const launched = await getJson(`${helperOrigin()}/launch`, 45000);
		const after = await cdpStatus();
		return { chrome: after.up ? "launched" : "failed", helper, launched, ...after };
	}

	await winCmd(`start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launchPs1()}"`, 4000);
	for (let i = 0; i < 20; i++) {
		await new Promise((r) => setTimeout(r, 1000));
		const after = await cdpStatus();
		if (after.up) return { chrome: "launched-script", helper, ...after };
	}
	const after = await cdpStatus();
	return {
		chrome: after.up ? "launched-script" : "failed",
		helper,
		...after,
		error: after.up ? undefined : helper.error || `CDP ${cdpOrigin()} down`,
	};
}

function textResult(obj: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

export default function registerCdp(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "foundry_cdp",
		label: "Foundry CDP",
		description:
			"Windows Chrome CDP helper for Foundry. health/status/launch. Do not use CUA or WSL Chrome.",
		promptSnippet: "Use foundry_cdp to start or probe Windows Chrome CDP. foundry_use load still joins a world.",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("health"),
				Type.Literal("status"),
				Type.Literal("launch"),
			], { description: "health=helper only. status=helper+CDP. launch=start Chrome." }),
		}),
		renderCall(_args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(theme.fg("toolTitle", theme.bold(lastHeader)));
			return text;
		},
		async execute(_id, params) {
			const action = params.action;
			if (action === "health") {
				const helper = await helperHealth();
				lastHeader = `${HEX} foundry-cdp ${DOT} helper ${helper ? "up" : "down"}`;
				return textResult({ helper, url: `${helperOrigin()}/health` });
			}
			if (action === "status") {
				const [helper, cdp] = await Promise.all([helperHealth(), cdpStatus()]);
				lastHeader = `${HEX} foundry-cdp ${DOT} ${cdp.up ? "up" : "down"}`;
				return textResult({ helper, cdp, helperUrl: helperOrigin(), cdpUrl: cdpOrigin() });
			}
			const chrome = await ensureChrome();
			lastHeader = `${HEX} foundry-cdp ${DOT} ${chrome.up ? "up" : "down"}`;
			return textResult(chrome);
		},
	});
}
