// Child process host for the main DesktopSession.
// Running the native addon in a separate OS process lets dropSession() kill a
// wedged UI Automation / InputBusy worker and release its process-wide locks.

import { loadNative } from "./native.mjs";
import { SETTINGS } from "./config.mjs";

const escapeStopKey = process.argv[2];
const testAddon = process.env.PAOTUI_TEST_ADDON;
const { native } = testAddon
	? await import(testAddon)
	: await loadNative(msg => process.send?.({ type: "log", message: msg }));
const session = new native.DesktopSession({ escapeStopKey, advisoryVerification: SETTINGS.takeover !== "refuse" });

const features = {
	takeoverBatch: typeof session.takeoverBatch === "function",
	takeoverLease: typeof session.beginTakeoverLease === "function" && typeof session.endTakeoverLease === "function",
	currentForegroundLease: typeof session.beginCurrentForegroundLease === "function" && typeof session.endTakeoverLease === "function",
	wgc: typeof session.wgcStart === "function" && typeof session.wgcWaitFrame === "function" && typeof session.wgcStop === "function",
};
const meta = () => ({
	escapeStops: session.escapeStops,
	capabilities: session.capabilities,
	screenState: session.screenState,
	features,
});
const warnings = () => session.verificationWarnings ?? [];

process.on("message", async msg => {
	if (!msg || typeof msg !== "object") return;
	const { id, method, args = [] } = msg;
	try {
		// The getter is synchronous and can answer while the native command queue is hung.
		const result = method === "readEscapeStops" ? session.escapeStops : await session[method](...args);
		process.send?.({ type: "reply", id, ok: true, result, warnings: warnings(), meta: meta() });
		if (method === "close") process.exit(0);
	} catch (error) {
		process.send?.({ type: "reply", id, ok: false, message: error?.message ?? String(error), warnings: warnings(), meta: meta() });
		if (method === "close") process.exit(1);
	}
});

process.send?.({ type: "ready", meta: meta() });
