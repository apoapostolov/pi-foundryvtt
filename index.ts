import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerCdp from "./src/cdp.ts";
import registerLiveSync from "./src/live-sync.ts";
import registerPack from "./src/pack.ts";
import registerSession from "./src/session.ts";

export default function (pi: ExtensionAPI): void {
	registerCdp(pi);
	registerSession(pi);
	registerLiveSync(pi);
	registerPack(pi);
}
