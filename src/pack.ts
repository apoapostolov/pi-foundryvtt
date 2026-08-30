import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { packScript, pythonBin } from "./config.ts";

type PackReport = {
	foundry?: boolean;
	phase?: string;
	id?: string;
	project?: string | null;
	skills?: string[];
	prompt?: string;
};

export default function registerPack(pi: ExtensionAPI): void {
	let phase = "core";
	let lastLabel = "";

	const paint = (
		ui: { setStatus: (k: string, t: string | undefined) => void } | undefined,
		report: PackReport,
	) => {
		if (!ui) return;
		if (!report.foundry) {
			ui.setStatus("foundry-pack", undefined);
			lastLabel = "";
			return;
		}
		const bits = ["foundry pack", report.phase || "core"];
		if (report.id) bits.push(report.id);
		const label = bits.join(" · ");
		if (label !== lastLabel) ui.setStatus("foundry-pack", label);
		lastLabel = label;
	};

	const query = async (
		cwd: string,
		text: string,
		signal?: AbortSignal,
	): Promise<PackReport | null> => {
		const script = packScript();
		if (!existsSync(script)) return null;
		const r = await pi.exec(
			pythonBin(),
			[script, "--cwd", cwd, "--text", text, "--phase-in", phase, "--emit", "json", "--include-prompt"],
			{ timeout: 15000, signal: signal ?? undefined },
		);
		if (r.code !== 0 || !r.stdout?.trim()) return null;
		try {
			return JSON.parse(r.stdout) as PackReport;
		} catch {
			return null;
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		phase = "core";
		lastLabel = "";
		const report = await query(ctx.cwd, "", ctx.signal);
		if (report?.foundry && report.phase) phase = report.phase;
		if (ctx.hasUI) paint(ctx.ui, report || { foundry: false });
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const report = await query(ctx.cwd, event.prompt || "", ctx.signal);
		if (!report?.foundry) {
			if (ctx.hasUI) paint(ctx.ui, { foundry: false });
			return;
		}
		if (report.phase) phase = report.phase;
		if (ctx.hasUI) paint(ctx.ui, report);
		const extra = (report.prompt || "").trim();
		if (!extra) return;
		return { systemPrompt: `${event.systemPrompt}\n\n${extra}` };
	});
}
