// Tool catalogue and handlers. Window input uses takeover by default, with
// background-first ("fallback") and no-takeover ("refuse") modes.

import { createHash } from "node:crypto";
import { HOST, SETTING_SOURCES, SETTINGS, SETTINGS_FILE, VERSION } from "./config.mjs";
import { dataDir } from "./settings.mjs";
import { describeOpened, describeWindow, describeWindowMiss, openedSince, snapshotWindows } from "./windows.mjs";
import { dropSession, getNative, getSession as openSession, onMainDropped, peekSession, sessionSupports, setSessionLogger, useNative } from "./session.mjs";
import { cropScale, decodePng, encodePng, isUniform, pngDimensions } from "./blank.mjs";
import { captureCaps, estimateImageTokens, imageCostLine } from "./image-cost.mjs";
import { screenshotDelta } from "./delta.mjs";
import { layoutAxFrames, renderAxFrame } from "./ax-frames.mjs";
import { InputAudit, inputActions } from "./input-audit.mjs";
import { LiveHub, LIMITS as LIVE_LIMITS, cropPng } from "./live.mjs";
import { LiveStream } from "./live-stream.mjs";
import { AxCache, inWindowBounds, isExactMatch, nodeMatches, sameBounds, sameWindow } from "./ax-cache.mjs";
import { dragMs, placements, samplePath, sampleStroke } from "./gesture.mjs";
import { stopValueWatcher, warmValueWatcher, win32Values } from "./win32-value.mjs";

const TAKEOVER = SETTINGS.takeover;
const MAX_W = SETTINGS.max_width;
const MAX_H = SETTINGS.max_height;
const IMAGE_MAX_EDGE = SETTINGS.image_max_edge || undefined;
const CALL_MS = SETTINGS.call_timeout_ms;
const AX_MS = Math.min(SETTINGS.ax_timeout_ms, CALL_MS);
/** Calls that wait on another app's UI Automation provider: a shorter deadline, because a hung one never returns. */
const AX_BOUND = new Set([
	"ax_tree", "observe", "ax_find", "ax_element", "ax_element_at", "ax_focused", "menu_items",
	"element_press", "element_set_value", "element_focus", "menu_select",
]);
/** Stateless reads: their own session, outside the call queue, so nothing stuck delays them. */
const UNQUEUED = new Set(["capabilities", "list_displays", "list_windows", "list_applications", "clipboard_read", "reset_session", "live_start", "live_frame", "live_stop"]);
const BG = "BackgroundUnavailable: ";

// ---------- schema helpers ----------
const str = description => ({ type: "string", description });
const int = description => ({ type: "integer", description });
const numb = description => ({ type: "number", description });
const bool = description => ({ type: "boolean", description });
const strs = description => ({ type: "array", items: { type: "string" }, description });
const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const TARGET = str(
	'Window id from list_windows (a "window:<id>" prefix is accepted), "desktop", or "display:<id>" / "display:active" / "display:all". ' +
		"Prefer a window id so the input stays scoped to that window; desktop/display input directly drives the user's pointer and keyboard.",
);
const REF = str('Element ref from ax_tree/ax_find, e.g. "e12".');
const X = numb('x in pixels of the most recent FULL screenshot of the same target (not zoom pixels, not AX coordinates); with frame: "window", pixels from the window\'s top-left corner.');
const FRAME = str(
	'"screenshot" (default): x,y are pixels of the latest full screenshot of this target. "window": x,y are logical pixels from the window\'s top-left corner (list_windows width/height; an ax_find bound minus the window x,y). It keeps the target\'s capture sizing and changes baseline. If a frame is needed, the server uses the last requested bounds or the defaults.',
);
const Y = numb("y in the same frame as x.");
const TAKEOVER_OPT = bool(
	'Omit to follow the plugin setting ("prefer" uses real input first, "fallback" tries background input first, "refuse" disables takeover). Use true for reliable input in Chromium (including Brave), Electron, and terminal hosts when takeover is allowed. Takeover brings the window forward and can interrupt the user. For window targets, use false to request background-only input; desktop and display targets send real input.',
);
const KEYS = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: 'Key chord, e.g. "ctrl+s", "enter", "ctrl+shift+p", or ["ctrl","s"].' };
const POINTER = {
	button: str('"left" (default), "right" or "middle".'),
	count: int("Click count, e.g. 2 for a double click."),
	modifiers: strs('Modifier keys held during the click, e.g. ["shift"].'),
	takeover: TAKEOVER_OPT,
};
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ACT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

function tool(name, title, description, inputSchema, annotations, run) {
	return { def: { name, title, description, inputSchema, annotations: { title, ...annotations } }, run };
}

// ---------- session ----------
let escapeSeen;
// Calls are numbered as they arrive. When an Escape is acknowledged, every input call
// that arrived before that point is refused: the user stopped all of it, not one call.
let callSeq = 0;
let escapeFence = 0;
const fenceEscape = () => { escapeFence = callSeq; };
let queue = Promise.resolve();
/** Calls queued or running, by request id, so a client cancel reaches the right one. */
const calls = new Map();
/** Grace for a cancelled call to settle before its session is abandoned. */
const CANCEL_GRACE_MS = 1000;

/** Extra run time a call may use (a hold lasts up to 100 s; a window wait up to 10 s). */
const MAX_WINDOW_WAIT_MS = 10_000;

/** omp's validateHold: a hold lasts 0..100 seconds. */
function holdSeconds(d) {
	if (typeof d !== "number" || !Number.isFinite(d) || d < 0 || d > 100)
		throw new Error(`InvalidArguments: duration must be seconds in the range 0..100; got ${typeof d === "number" ? d : typeof d}; nothing was sent`);
	return d;
}

/** The session that holds frames and refs; queued calls only. */
async function getSession(ctx) {
	ctx.used.add("main");
	const s = await openSession("main", ctx.budget);
	ctx.mainSession = s;
	// A replacement worker can start a new counter. Keep unreported stops on the current worker.
	escapeSeen = Math.min(escapeSeen ?? s.escapeStops, s.escapeStops);
	return s;
}

/** The session for stateless reads. */
async function getProbe(ctx) {
	ctx.used.add("probe");
	return openSession("probe", ctx.budget);
}

/** Window each element ref was read from, to tell which process an action on it belongs to. */
const refTargets = new Map();
// Tie the baselines to their native input frames. A recycled main session has no baselines.
const screenshotBaselines = new WeakMap();
const inputFrames = new WeakMap();
// Captions can outlive a native session in host history, so don't reuse an id after a reset.
const fullFrameCounts = new Map();
onMainDropped(() => refTargets.clear());
const noteRefs = (target, refs) => {
	for (const ref of refs) if (ref) refTargets.set(ref, String(target));
};

/** Resolve a Windows AX node through native handles on its ancestors. */
async function owningAxWindow(s, node, attributes, windows, { keepUnlisted = false, verifyPid = false } = {}) {
	if (!windows?.length) return;
	const listed = new Map(windows.map(window => [String(window.id), window]));
	const hitTitle = node.title;
	const seen = new Set([node.ref]);
	for (;;) {
		const handle = attributes.find(([name]) => name === "NativeWindowHandle")?.[1];
		const id = /^I4\(([1-9]\d*)\)$/.exec(handle ?? "")?.[1];
		const window = listed.get(id);
		if (window) {
			const pid = /^I4\(([1-9]\d*)\)$/.exec(axAttribute(attributes, "ProcessId") ?? "")?.[1];
			return !verifyPid || (pid && Number(pid) === window.pid) ? { id, window } : undefined;
		}
		// Child controls can have HWNDs too. Only an AX window or popup marks a distinct surface.
		if (keepUnlisted && id && ["window", "dialog", "popup"].includes(node.role)) {
			const rawClass = attributes.find(([name]) => name === "ClassName")?.[1];
			const className = /^STRING\((.+)\)$/.exec(rawClass ?? "")?.[1];
			return { id, title: node.title || hitTitle, className };
		}
		const parent = await s.axParent(node.ref);
		if (!parent?.ref || seen.has(parent.ref)) return;
		seen.add(parent.ref);
		node = parent;
		attributes = await s.axAttributes(node.ref);
	}
}

/** How often a pending accessibility action is checked for a window it opened. */
const WATCH_MS = Math.max(10, Math.min(250, Math.floor(AX_MS / 5)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * Run a UI Automation action that can block while the app shows a modal dialog
 * (Win32 Invoke is synchronous). A new window of the target's process ends the
 * wait: the action was delivered, and the blocked worker is abandoned.
 * Resolves to the report lines.
 */
function watchAction(ctx, s, label, targetId, action, prepare) {
	// Activation is outside the watch. Each native attempt takes a fresh baseline.
	return guardedAx(ctx, s, () => watchNativeAction(ctx, s, label, targetId, action, prepare));
}

async function watchNativeAction(ctx, s, label, targetId, action, prepare) {
	const probe = await getProbe(ctx);
	const before = await snapshotWindows(probe);
	if (prepare) await prepare(before);
	const pid = before?.find(w => w.id === targetId)?.pid;
	const opened = async () => openedSince(before, await snapshotWindows(probe), pid);
	checkInputReady(ctx, s);
	let outcome;
	const done = Promise.resolve()
		.then(action)
		.then(
			() => (outcome = { ok: true }),
			error => (outcome = { ok: false, error }),
		);
	while (!outcome) {
		await Promise.race([done, sleep(WATCH_MS)]);
		if (outcome) break;
		// The call already ended (deadline or cancel): stop watching, or the timer keeps the process alive.
		if (ctx.over) return new Promise(() => {});
		const found = await opened();
		if (!found.length) continue;
		// Without a known process, only a window that took the foreground counts.
		if (pid === undefined && !found.some(w => w.focused)) continue;
		await Promise.race([done, sleep(WATCH_MS)]);
		if (outcome) break;
		await dropSession("main", 300);
		return [
			`${label}: delivered. It had not returned because a new window opened: ${describeOpened(found)}. Do not repeat it.`,
			RECYCLED,
		];
	}
	const message = outcome.ok ? "" : outcome.error?.message ?? String(outcome.error);
	if (AX_FOREGROUND_REFUSED.test(message)) throw outcome.error;
	const found = await opened();
	if (outcome.ok) return found.length ? [label, `new window: ${describeOpened(found)}`] : [label];
	if (!found.length) throw outcome.error;
	if (pid !== undefined && /UI Automation failed|AxUnconfirmed|did not reply/.test(message)) {
		await dropSession("main", 300);
		return [
			`${label}: delivered. The native call then reported "${message}", but a new window opened: ${describeOpened(found)}. Do not repeat it.`,
			RECYCLED,
		];
	}
	throw new Error(`${message} (a new window opened meanwhile: ${describeOpened(found)}; the action may have taken effect, so inspect before retrying)`);
}

const text = t => ({ type: "text", text: t });
const json = v => text(JSON.stringify(v, null, 1));
/** A note beside a JSON reply: an embedded text resource, so text items stay parseable JSON. */
/** Default cap of an unfiltered list_applications reply (the full list can pass 100 KB). */
const APP_LIMIT = 50;
const hint = t => ({ type: "resource", resource: { uri: "paotui://hint", mimeType: "text/plain", text: t } });
const isScreen = target => target === "desktop" || String(target).startsWith("display:");
const chord = keys => {
	const list = typeof keys === "string" ? keys.split("+").map(k => k.trim()).filter(Boolean) : keys;
	if (!Array.isArray(list) || list.length === 0) throw new Error('keys must be a chord such as "ctrl+s" or ["ctrl","s"]');
	return list;
};
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));

function refuse(call, effect, route = "Use a window target, an element action, or ask the user.") {
	throw new Error(
		`${BG}${call} would ${effect}; the plugin's takeover setting is "refuse", which keeps input in the background, so nothing was sent. ${route}`,
	);
}

const ELEMENT_ACTIONS = ["press", "toggle", "expand", "collapse", "select", "scrollintoview"];
const ELEMENT_ACTION_NAMES = ELEMENT_ACTIONS.join(", ");

function actionKey(action) {
	const key = action.trim().toLowerCase().replace(/^ax/, "");
	return key === "invoke" ? "press" : key;
}

/** omp's valueText: a number that cannot be written exactly as plain decimal text is refused. */
function valueText(value) {
	if (typeof value === "string") return value;
	const t = String(value);
	if (Number.isInteger(value) && !Number.isSafeInteger(value))
		throw new Error(
			`InvalidArguments: value ${t} is a whole number past 2^53 that a number cannot hold exactly; pass it as a decimal string such as "9007199254740993"; nothing was sent`,
		);
	if (/e/i.test(t))
		throw new Error(`InvalidArguments: value ${t} prints with an exponent; pass it as a decimal string such as "0.0000001"; nothing was sent`);
	return t;
}

/** The user's physical Escape stops takeover input; refuse the next input call once so the agent stops and reports. */
function checkEscape(s, writeStarted = false, acknowledge = true) {
	const stops = s.escapeStops;
	if (stops > escapeSeen) {
		if (acknowledge) {
			escapeSeen = stops;
			fenceEscape();
		}
		throw new Error(
			"UserStopped: the user pressed Escape to stop computer input. " +
			(writeStarted ? "The value write may have applied. " : "Nothing was sent. ") +
			"Stop using the computer, tell the user what you did and what remains, and continue only if they ask.",
		);
	}
}

/**
 * Native fails a takeover call when the foreground changes under it, which is
 * what a keystroke that opens a dialog does. Resolves to the window now in front
 * when it belongs to the target's process, else undefined.
 */
/** Reads the windows now; the returned function lists windows of the target's process opened since. */
async function windowWatch(ctx, target) {
	const probe = await getProbe(ctx);
	const before = await snapshotWindows(probe);
	const pid = before?.find(w => String(w.id) === String(target))?.pid;
	if (pid === undefined) return undefined;
	return async () => openedSince(before, await snapshotWindows(probe), pid);
}

async function openedByTakeover(ctx, target, message) {
	if (ctx.inputStepsSent || ctx.inputStepsRemaining > 1 ||
		!/foreground changed during takeover/.test(message) || target === "element" || isScreen(target)) return undefined;
	const list = await snapshotWindows(await getProbe(ctx));
	const pid = list?.find(w => String(w.id) === String(target))?.pid;
	const front = list?.find(w => w.focused);
	return pid !== undefined && front && String(front.id) !== String(target) && front.pid === pid ? front : undefined;
}

const openedReply = (method, front, why) => [
	text(
		[
			`${method}: sent`,
			...(why ? [`${method} ran in takeover because ${why}`] : []),
			`it opened ${describeWindow(front)}, which is now in front; focus was left there on purpose. Act on that window id and do not repeat the input.`,
		].join("\n"),
	),
];

/** Windows' foreground lock can refuse a takeover activation for a moment (recent user input, another app's focus request). Nothing was sent then. */
const ACTIVATE_REFUSED = /^InputFailed: Windows refused to activate the exact target window (\d+); no input was sent$/;
const NO_FOREGROUND = /^InputFailed: (?:cannot save the current foreground window(?:; no input was sent)?|the previous foreground window is unavailable; no input was sent)$/;
/** Windows' foreground lock can also refuse raise_window; raise_window sends no input. */
const RAISE_REFUSED = /refused to raise window[^\n]*foreground lock/;
// Win32 guards UIA presses and value writes before dispatch, including after pattern lookup.
// menu_select resolves the existing menu without opening it, then guards before dispatching the command.
const AX_FOREGROUND_REFUSED = /^BackgroundUnavailable: window (\d+)( \([^\r\n]*\))? can take foreground during UI Automation actions; no action was sent; use coordinate input instead$/;
const WPF_CLICK_REFUSED = /^BackgroundUnavailable: window (\d+)(?: \([^\r\n]*\))? drops background mouse_click events: WPF ignores posted [^\r\n]*; no input was sent$/;
const FOREGROUND_ONLY_INPUT = /\b(?:Chrome_WidgetWin(?:_\d+)?|Chromium|WebView2)\b|Gecko element needs system keystrokes|focusing it would bring the window to the front/i;
/** Pauses before each retry of a refused activation; two retries. */
const STOP_ON_REFUSAL = process.env.PAOTUI_STOP_ON_REFUSAL === "1";
const ACTIVATE_RETRY_MS = STOP_ON_REFUSAL ? [] : [250, 750];
const plainPrimaryClick = ({ button = "left", count = 1, modifiers }) =>
	button === "left" && count === 1 && !modifiers?.length;
const WAIT_FOR_ENABLED = " The target element is disabled. Wait for it to become enabled.";

function containsPoint(window, { x, y }) {
	return x >= window.x && x < window.x + window.width && y >= window.y && y < window.y + window.height;
}

function wpfClickPoint(s, args, node, window) {
	if (args.ref !== undefined)
		return node?.width > 0 && node?.height > 0 ? { x: node.x + node.width / 2, y: node.y + node.height / 2 } : undefined;
	if (args.frame === "window") return { x: window.x + args.x, y: window.y + args.y };
	const frame = inputFrames.get(s)?.get(args.target)?.frame;
	if (frame && frame.windowWidth === window.width && frame.windowHeight === window.height) {
		return {
			x: window.x + args.x * window.width / frame.coordinateWidth,
			y: window.y + args.y * window.height / frame.coordinateHeight,
		};
	}
}

function wpfCoverRecovery(hitWindow, target, windows) {
	const cover = hitWindow.window;
	const description = cover ? `Window ${describeWindow(cover)}` : [
		`Unlisted window id ${hitWindow.id}`,
		hitWindow.title && JSON.stringify(hitWindow.title),
		hitWindow.className && `(class ${JSON.stringify(hitWindow.className)})`,
	].filter(Boolean).join(" ");
	const blocker = ` ${description} covers the click point.`;
	if (target.focused === true) {
		return cover ? `${blocker} Ask the user to move or close that window.`
			: `${blocker} Ask the user to dismiss the popup (for example, press Escape or click outside it).`;
	}
	if (!cover)
		return `${blocker} Ask the user to dismiss the popup and then bring ${describeWindow(target)} to the foreground by clicking its title bar.`;
	// A listed cover above the current foreground may stay above the target after activation.
	const foreground = windows.find(w => w.focused);
	const ifStillOnTop = foreground && windows.indexOf(cover) < windows.indexOf(foreground)
		? " (and move or close the covering window if it stays on top)" : "";
	return `${blocker} Ask the user to bring ${describeWindow(target)} to the foreground${ifStillOnTop}.`;
}

async function wpfNonInvokableRecovery(s, args, hit, target) {
	const reason = " The element at the click point has no UI Automation press action.";
	if (args.value !== undefined) return `${reason} Ask the user to enter the value manually in the target field.`;
	if (target.focused && (hit.role === "statictext" || hit.role === "image")) {
		const parent = await s.axParent(hit.ref).catch(() => undefined);
		if (parent?.ref && parent.enabled && parent.actions?.includes("press"))
			return `${reason} Use element_press on its clickable ancestor ${parent.ref}.`;
	}
	if (TAKEOVER !== "refuse") return `${reason} Retry the click with takeover: true.`;
	return `${reason} Ask the user to click manually in the target window.`;
}

/** Explain a WPF refusal using the requested point and the current desktop hit. */
async function wpfClickBlocker(s, args, targetId, windows) {
	const node = args.ref === undefined ? undefined : await s.axNode(args.ref).catch(() => undefined);
	if (node?.enabled === false) return WAIT_FOR_ENABLED;
	const target = windows?.find(w => String(w.id) === targetId);
	if (!target) return;
	const point = wpfClickPoint(s, args, node, target);
	if (point && containsPoint(target, point)) {
		try {
			const hit = await s.axElementAt("desktop", point.x, point.y);
			if (hit?.ref) {
				const hitWindow = await owningAxWindow(s, hit, await s.axAttributes(hit.ref), windows, { keepUnlisted: true });
				if (hitWindow?.id === targetId) {
					if (args.ref === undefined && hit.enabled === false) return WAIT_FOR_ENABLED;
					if (!hit.actions?.includes("press")) return await wpfNonInvokableRecovery(s, args, hit, target);
					return;
				}
				if (hitWindow && (!hitWindow.window || containsPoint(hitWindow.window, point)))
					return wpfCoverRecovery(hitWindow, target, windows);
			}
		} catch {} // An unavailable hit-test leaves only the window snapshot to work with.
	}
	// Windows above the target can overlap it without holding focus. A rectangle alone does not identify the hit.
	const above = windows.slice(0, windows.indexOf(target));
	if (above.some(w => point ? containsPoint(w, point) : overlap(w, target) > 0)) {
		const step = target.focused ? "uncover the target window" : `bring ${describeWindow(target)} to the foreground`;
		return ` Window coverage could not be verified at the click point. Ask the user to ${step}.`;
	}
	if (target.focused)
		return " The click point could not be verified in the foreground window. Ask the user to perform the click manually in the target window.";
}

/** Give one recovery step when the action needs the foreground and sent nothing. */
async function foregroundUnblock(ctx, targetId, { manual = false, wpfClick, background = false } = {}) {
	if (manual && targetId === undefined)
		return " The target window could not be identified. Ask the user to perform the action manually.";
	if (wpfClick && (!wpfClick.args || !plainPrimaryClick(wpfClick.args)))
		return " WPF background clicks support only a single unmodified left click. Ask the user to perform this gesture manually in the target window.";
	const probe = await getProbe(ctx).catch(() => undefined);
	const list = probe && (await snapshotWindows(probe));
	const clickBlocker = wpfClick && await wpfClickBlocker(wpfClick.session, wpfClick.args, targetId, list);
	if (clickBlocker) return clickBlocker;
	const holder = list?.find(w => w.focused);
	if (holder && String(holder.id) === String(targetId)) {
		return manual ? " The target is already in the foreground. Ask the user to perform the action manually."
			: " The target is now in the foreground. Retry this action once.";
	}
	const blocker = holder ? `Foreground is currently held by ${describeWindow(holder)}.` : "The foreground holder is unavailable in list_windows.";
	const next = manual ? "Ask the user to perform the action manually in the target window."
		: background ? "Try takeover: false if the app accepts background input. Otherwise ask the user to bring the target window to the foreground."
		: "Ask the user to bring the target window to the foreground.";
	return ` ${blocker} ${next}`;
}

async function axForegroundRefusal(ctx, message, backgroundOnly = false) {
	const match = AX_FOREGROUND_REFUSED.exec(message);
	if (!match) return undefined;
	const [, id, windowClass = ""] = match;
	const mode = backgroundOnly ? " This call selected background-only input." : "";
	return new Error(`${BG}Window ${id}${windowClass} must be in the foreground for this UI Automation action. No action was sent.${mode}${await foregroundUnblock(ctx, id)}`);
}

/** send() in takeover (or raise_window), retried after a pause when Windows refused the activation and nothing was sent. Notes each retry. */
async function sendActivating(s, send, opts, notes, pattern = ACTIVATE_REFUSED, attempt = 0) {
	for (let i = attempt; ; i++) {
		if (i) {
			await sleep(ACTIVATE_RETRY_MS[i - 1]);
			checkEscape(s);
		}
		try {
			const result = await send(opts);
			if (i) notes?.push(`Windows refused to bring the window forward ${i === 1 ? "once" : `${i} times`}; the retry worked`);
			return result;
		} catch (error) {
			if (i >= ACTIVATE_RETRY_MS.length || !pattern.test(error?.message ?? String(error))) throw error;
		}
	}
}

/** Prefer real input, but try background after a Windows activation failure that sent nothing. */
async function input(ctx, s, method, target, opts, send, clickArgs) {
	if (ctx.call?.guardedSequence) {
		const deliver = send;
		send = async options => {
			if (options.takeover === true && !(await ctx.call.ensureTakeover?.()))
				throw new Error("NativeFeatureUnavailable: guarded foreground sequences require the bundled takeover-lease addon; nothing was sent for this step");
			return deliver(options);
		};
	}
	checkEscape(s);
	const screen = target !== "element" && isScreen(target);
	if (TAKEOVER === "refuse") {
		if (opts.takeover === true) refuse(`${method} with takeover: true`, "take the user's keyboard and pointer");
		if (screen) refuse(`${method} on ${target}`, "drive the user's real pointer and keyboard");
	}
	const prefer = !screen && opts.takeover === undefined && TAKEOVER === "prefer";
	const notes = [];
	const watch = target !== "element" && !screen ? await windowWatch(ctx, target) : undefined;
	let result;
	let refusedWindow;
	let backgroundReason;
	try {
		if (prefer) {
			const original = opts;
			const stepsBefore = ctx.inputStepsSent ?? 0;
			opts = { ...opts, takeover: true, returnFocus: true };
			try {
				result = await send(opts);
			} catch (error) {
				const message = error?.message ?? "";
				refusedWindow = ACTIVATE_REFUSED.exec(message)?.[1];
				backgroundReason = refusedWindow ? "Windows refused takeover"
					: NO_FOREGROUND.test(message) ? "there was no previous foreground window to restore" : undefined;
				if (!backgroundReason) throw error;
				if (STOP_ON_REFUSAL) throw error;
				checkInputReady(ctx, s);
				const takeoverOpts = opts;
				const backgroundStart = ctx.inputStepsSent ?? 0;
				opts = { ...original, takeover: false };
				try {
					result = await send(opts);
					const route = backgroundStart > stepsBefore
						? "used takeover for earlier steps, then finished in the background" : "ran in the background";
					notes.push(`${method} ${route} because ${backgroundReason}`);
				} catch (backgroundError) {
					if (!refusedWindow || !backgroundError?.message?.startsWith(BG)) throw backgroundError;
					const usedBackground = (ctx.inputStepsSent ?? 0) > backgroundStart;
					opts = takeoverOpts;
					// The initial takeover already failed; only its two delayed retries remain.
					result = await sendActivating(s, retryOpts => {
						checkInputReady(ctx, s);
						return send(retryOpts);
					}, opts, notes, ACTIVATE_REFUSED, 1);
					const route = usedBackground
						? "used takeover and background input, then finished in takeover"
						: "ran in takeover after the background route was unavailable";
					notes.push(`${method} ${route}; ${describeFocusReturn(result?.focusReturn ?? result)}`);
				}
			}
		} else {
			result = opts.takeover === true ? await sendActivating(s, send, opts, notes) : await send(opts);
		}
	} catch (error) {
		const msg = error?.message ?? String(error);
		const axGuard = AX_FOREGROUND_REFUSED.test(msg);
		// A foreground-only AX guard confirms the current step sent nothing.
		if (axGuard && (opts.takeover !== undefined || TAKEOVER !== "fallback")) {
			if (opts.takeover === false && !backgroundReason && !screen) throw await axForegroundRefusal(ctx, msg, true);
			throw error;
		}
		if (backgroundReason && msg.startsWith(BG)) {
			const windowId = refusedWindow ?? (target === "element" ? /\bwindow (\d+)\b/.exec(msg)?.[1] : target);
			throw new Error(`${msg}. Takeover could not start because ${backgroundReason}; this action has no background route.${await foregroundUnblock(ctx, windowId)}`);
		}
		const wpfRefusal = WPF_CLICK_REFUSED.exec(msg);
		if (msg.startsWith(BG) && (wpfRefusal || FOREGROUND_ONLY_INPUT.test(msg)) && (opts.takeover === false || TAKEOVER === "refuse")) {
			const windowId = wpfRefusal?.[1] ?? /\bwindow (\d+)\b/.exec(msg)?.[1];
			const mode = opts.takeover === false ? "This call selected background-only input."
				: 'The plugin\'s takeover setting is "refuse".';
			const recovery = await foregroundUnblock(ctx, windowId, wpfRefusal
				? { wpfClick: { session: s, args: clickArgs } }
				: { manual: true });
			throw new Error(`${msg}. ${mode}${recovery}`);
		}
		if (!msg.startsWith(BG) || opts.takeover !== undefined) {
			const front = await openedByTakeover(ctx, target, msg);
			if (front) return openedReply(method, front);
			if (/^InvalidCoordinateFrame/.test(msg) && !isScreen(target) && target !== "element") {
				// No capture of an unknown window: say the window is missing, not that a screenshot is.
				const list = await snapshotWindows(await getProbe(ctx)).catch(() => undefined);
				if (list?.length && !list.some(w => String(w.id) === String(target)))
					throw new Error(`WindowNotFound: window ${target} is not in list_windows; nothing was sent`);
			}
			if (/^InvalidCoordinateFrame/.test(msg))
				throw new Error(`${msg}. Without a screenshot, pass frame: "window" with pixels from the window's top-left corner, or use element_click.`);
			const refused = ACTIVATE_REFUSED.exec(msg);
			if (opts.takeover === true && refused) {
				const prior = backgroundReason ? " The background route was also unavailable." : "";
				throw new Error(`${msg} (Windows' foreground lock refused it ${ACTIVATE_RETRY_MS.length + 1} times in a row).${prior}${await foregroundUnblock(ctx, refused[1], { background: TAKEOVER === "prefer" && !backgroundReason })}`);
			}
			if (opts.takeover === true && NO_FOREGROUND.test(msg)) {
				const next = method === "element_set_value" ? "Ask the user to bring the target window forward."
					: "Try takeover: false if the app accepts background input. Otherwise ask the user to bring the target window forward.";
				throw new Error(`${msg}. Takeover needs a foreground window to hand focus back to. ${next}`);
			}
			throw error;
		}
		if (TAKEOVER === "refuse")
			throw new Error(`${msg}; the plugin's takeover setting is "refuse", so no takeover happened`);
		const why = axGuard ? (method === "click" || method === "element_click"
			? "the background click's accessibility action requires the foreground" : "the accessibility action requires the foreground")
			: msg.slice(BG.length).replace(/(?:;|,? so) (?:nothing|no input) was sent$/, "");
		try {
			result = await sendActivating(s, send, { ...opts, takeover: true, returnFocus: true }, notes);
		} catch (rerun) {
			const m = rerun?.message ?? String(rerun);
			if (AX_FOREGROUND_REFUSED.test(m)) throw rerun;
			const front = await openedByTakeover(ctx, target, m);
			if (front) return openedReply(method, front, why);
			const refused = ACTIVATE_REFUSED.exec(m);
			if (refused) {
				throw new Error(`${m} (Windows' foreground lock refused it ${ACTIVATE_RETRY_MS.length + 1} times in a row).${await foregroundUnblock(ctx, refused[1])}`);
			}
			if (NO_FOREGROUND.test(m) && (axGuard || FOREGROUND_ONLY_INPUT.test(why))) {
				throw new Error(`${m}. No window is in the foreground to hand focus back to. Ask the user to bring the target window to the foreground.`);
			}
			const hint = NO_FOREGROUND.test(m)
				? /XAML hosts/.test(why)
					? " No window is in the foreground, and this XAML window takes keys only from the foreground; its menus need the foreground too, so element_press on them fails as well. Set text with element_set_value; for keystrokes or menu commands, ask the user."
				: method === "element_set_value"
					? " No window is in the foreground to hand focus back to. Click the field with element_click and send the text with type_text to its window (both can run in the background), or ask the user."
					: " No window is in the foreground to hand focus back to. Use an AX route (element_set_value / element_press), or ask the user before raise_window on the target."
				: "";
			throw new Error(`${m} (${method} fell back to takeover because ${why}, and the takeover failed.${hint})`);
		}
		notes.push(`${method} ran in takeover because ${why}; ${describeFocusReturn(result?.focusReturn ?? result)}`);
		opts = { ...opts, takeover: true };
	}
	if (method === "drag" && opts.takeover !== true)
		notes.push(
			TAKEOVER === "refuse"
				? "the drag ran in the background; apps that read the real pointer (Excel's fill handle, many canvases) ignore it, and this plugin's takeover setting is \"refuse\": if nothing changed, ask the user"
				: "the drag ran in the background; apps that read the real pointer (Excel's fill handle, many canvases) ignore it: if nothing changed, rerun it once with takeover: true",
		);
	const opened = watch ? await watch() : [];
	if (opened.length)
		notes.push(`it opened ${describeOpened(opened)}${opened.some(w => w.focused) ? "" : " (not in front now)"}. Act on that window id and do not repeat the input.`);
	if (result?.unconfirmed) notes.push(`text was sent but not confirmed read: ${result.unconfirmed}`);
	return [text([`${method}: sent`, ...notes].join("\n") + "\nVerify the effect with screenshot changes: true or ax_tree.")];
}

function describeFocusReturn(focus) {
	return focus?.handedBack === true ? "focus was handed back to the app that was in front before"
		: focus?.stayedOnTarget === true ? `focus stayed on the target window (pid ${focus.frontPid}); it was not handed back`
		: focus?.previousPid !== undefined && focus.previousPid === focus.frontPid ? "the app in front before is still in front"
		: focus?.frontPid !== undefined ? `pid ${focus.frontPid} is now in front (before: pid ${focus.previousPid ?? "unknown"})`
		: "where focus ended was not confirmed";
}

const axTakeoverNote = ctx =>
	`${ctx.name} ran in takeover because the accessibility action requires the foreground; ${describeFocusReturn(ctx.axTakeover)}`;

/**
 * A send for input() that types text with each "\t" as a Tab key press. Steps
 * already sent are not repeated when input() reruns the call in takeover: a
 * BackgroundUnavailable step sent nothing, so the rerun goes on from it.
 * A Tab followed by text waits TAB_SETTLE_MS first: a busy grid (Excel under
 * UIA load) can still be moving the selection and drop the next character
 * (round 6, item I: "rice" for "Price", about 1 in 50).
 */
const TAB_SETTLE_MS = 100;
function tabbed(ctx, value, sendText, sendTab) {
	const tab = before => async opts => {
		const result = await sendTab(opts);
		if (before) await sleep(TAB_SETTLE_MS);
		return result;
	};
	return stepped(ctx, value.split("\t").flatMap((part, i) => [...(i ? [tab(!!part)] : []), ...(part ? [opts => sendText(part, opts)] : [])]));
}

/** Send each step at most once, even when the next step changes delivery mode. */
function stepped(ctx, steps) {
	let done = 0;
	return async opts => {
		let result;
		for (; done < steps.length; done++) {
			ctx.inputStepsRemaining = steps.length - done;
			result = (await steps[done](opts)) ?? result;
			ctx.inputStepsSent = (ctx.inputStepsSent ?? 0) + 1;
		}
		ctx.inputStepsRemaining = 0;
		return result;
	};
}

/** Points of a pointer call in the input frame: unchanged for frame "screenshot", scaled from window pixels for "window". */
async function framePoints(s, ctx, a, points, window) {
	const frame = a.frame ?? "screenshot";
	if (frame === "screenshot") return points;
	if (frame !== "window") throw new Error(`InvalidArguments: frame must be "screenshot" or "window"; got ${JSON.stringify(frame)}; nothing was sent`);
	if (isScreen(a.target)) throw new Error('InvalidArguments: frame "window" needs a window id target; nothing was sent');
	const win = window ?? (await (await getProbe(ctx)).listWindows()).find(w => String(w.id) === String(a.target));
	if (!win) throw new Error(`WindowNotFound: window ${a.target} is not in list_windows; nothing was sent`);
	for (const p of points)
		if (!(p.x >= 0 && p.y >= 0 && p.x < win.width && p.y < win.height))
			throw new Error(`InvalidArguments: point (${p.x}, ${p.y}) is outside window ${a.target} (${win.width}x${win.height}); nothing was sent`);
	const state = inputFrameState(s, a.target);
	let f = state.frame;
	if (!f || f.windowWidth !== win.width || f.windowHeight !== win.height) {
		const options = f?.options ?? state.requestedCaps ?? caps({});
		const capture = await s.capture(a.target, options);
		f = rememberInputFrame(state, capture, options, win);
	}
	const sx = f.coordinateWidth / win.width;
	const sy = f.coordinateHeight / win.height;
	return points.map(p => ({ x: p.x * sx, y: p.y * sy }));
}

/** The suffix the addon adds to an error raised while the session is locked. */
const LOCKED_TEXT = /\(the screen is locked\)/;

/** What a capture of a locked session shows; the Windows causes follow oh-my-pi's computer-screen-state note. */
const LOCKED_NOTE = "screenLocked: Windows reports a locked or disconnected session, or a secure desktop such as the UAC prompt. This frame does not show the app's current state; captures and input cannot confirm anything until someone unlocks or reconnects the session, or closes the secure desktop.";


function intersectRects(a, b) {
	const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
	return {
		x, y,
		width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
		height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
	};
}

const DISABLED_CLICK = "InputFailed: the element is disabled; no input was sent. Retry element_click once the element is enabled.";
const UNCOVER_CLICK = "InputFailed: no checked pointer point reaches the Chromium element; no input was sent. Expose the element and retry element_click.";
// Chromium's synchronous UIA result can still be the previous hit while its renderer checks the new point.
const CHROMIUM_HIT_SETTLE_MS = 50;
const PASSIVE_HIT_ROLES = new Set(["statictext", "image", "icon"]);
const axAttribute = (attributes, name) => attributes.find(([key]) => key === name)?.[1];
const isGecko = attributes => axAttribute(attributes, "FrameworkId") === "STRING(Gecko)";
const GECKO_DISABLED = "InputFailed: the Gecko element is disabled. Wait for it to become enabled.";
const CHROMIUM_VALUE_DISABLED = "InputFailed: the Chromium element is disabled. Wait for it to become enabled.";

const isChromiumTabClose = attributes => axAttribute(attributes, "FrameworkId") === "STRING(Chrome)" &&
	axAttribute(attributes, "ClassName") === "STRING(TabCloseButton)";

/** ClassName and tab roles alone are not proof: Chromium exposes HTML classes and ARIA roles too. */
async function nativeTabCloseOwner(s, ref) {
	const tab = await s.axParent(ref);
	if (tab?.role !== "tab" || !tab.ref) return;
	const seen = new Set([ref, tab.ref]);
	let inStrip = false;
	for (let node = await s.axParent(tab.ref); node?.ref && !seen.has(node.ref); node = await s.axParent(node.ref)) {
		if (node.nativeRole === "Document" || node.nativeRole === "RootWebArea" || node.role === "document" || node.role === "webarea")
			return;
		if (node.role === "tabgroup") inStrip = true;
		if (node.role === "window") {
			if (!inStrip) return;
			const root = await s.axAttributes(node.ref);
			// UI Automation exposes NativeWindowHandle as signed VT_I4; zero means no HWND.
			const handle = Number(/^I4\((-?\d+)\)$/.exec(axAttribute(root, "NativeWindowHandle"))?.[1]);
			if (axAttribute(root, "FrameworkId") === "STRING(Win32)" &&
				/^STRING\(Chrome_WidgetWin(?:_\d+)?\)$/.test(axAttribute(root, "ClassName")) &&
				handle !== 0 && handle >= -0x80000000 && handle <= 0x7fffffff)
				return { tabRef: tab.ref, windowRef: node.ref };
			return;
		}
		seen.add(node.ref);
	}
}

/** Re-run inside the modal watch's preflight, after any takeover activation. */
function prepareTabClose(s, ref) {
	let previous;
	const stale = () => new Error(`StaleRef: ${ref} expired; read the element again with ax_tree or ax_find`);
	return async () => {
		const owner = await nativeTabCloseOwner(s, ref);
		const attributes = owner && await s.axAttributes(ref);
		const current = attributes && isChromiumTabClose(attributes) ? owner : undefined;
		if (previous && (current?.tabRef !== previous.tabRef || current?.windowRef !== previous.windowRef)) throw stale();
		const node = await s.axNode(ref);
		if (!node) throw stale();
		if (!current) return;
		previous = current;
		const { width, height } = node;
		const cause = axAttribute(attributes, "IsOffscreen") === "BOOL(true)" ? "is offscreen"
			: Number.isFinite(width) && Number.isFinite(height) && (width <= 0 || height <= 0) ? "has empty bounds" : undefined;
		if (cause)
			throw new Error(`InputFailed: the browser tab's Close button ${cause}; no input was sent. Select tab ${current.tabRef} with element_press (action "select"). Verify that tab is active. Re-read it with ax_element (children: true) and press its visible Close button with element_press.`);
	};
}

async function enabledBrowserNode(s, ref, attributes, disabled) {
	if (axAttribute(attributes, "IsEnabled") === "BOOL(false)") throw new Error(disabled);
	const node = await s.axNode(ref);
	if (node.enabled === false) throw new Error(disabled);
	return node;
}

/** Resolve Gecko's inherited Invoke on direct link content or a group's anonymous text. */
async function geckoContentOwner(s, node, ownerRole) {
	if (!PASSIVE_HIT_ROLES.has(node?.role) || node.enabled === false ||
		!node.actions?.every(action => ["press", "invoke", "scrollintoview"].includes(action))) return;
	// Gecko advertises Invoke on both passive and independently clickable images
	// under a group. Keep those hits distinct and let the caller look for exposed points.
	if (ownerRole === "group" && (node.role !== "statictext" || node.childCount !== 0)) return;
	const attributes = await s.axAttributes(node.ref);
	if (axAttribute(attributes, "IsKeyboardFocusable") !== "BOOL(false)") return;
	if (ownerRole === "group" && (axAttribute(attributes, "AutomationId") !== "STRING()" ||
		axAttribute(attributes, "AriaRole") !== "STRING()")) return;
	const parent = await s.axParent(node.ref);
	if (parent?.role === ownerRole) return parent;
}

/** Ignore layout wrappers when looking for an ancestor that owns activation. */
async function geckoActivationAncestor(s, node) {
	const seen = new Set([node.ref]);
	for (let parent = await s.axParent(node.ref); parent?.ref && !seen.has(parent.ref); parent = await s.axParent(parent.ref)) {
		// Gecko's UIA text pattern can make a web document read as a textarea.
		if (["document", "window", "dialog"].includes(parent.role) ||
			(parent.role === "textarea" && axAttribute(await s.axAttributes(parent.ref), "AriaRole") === "STRING(document)")) return;
		if (["link", "button", "checkbox", "radio"].includes(parent.role) || parent.actions?.includes("invoke"))
			return parent;
		seen.add(parent.ref);
	}
}

async function requireGeckoActivationTarget(s, node, attributes) {
	if (!PASSIVE_HIT_ROLES.has(node.role) && node.role !== "group") return;
	const ancestor = await geckoActivationAncestor(s, node);
	if (ancestor?.role === "link" && ancestor.enabled === true)
		throw new Error(`InputFailed: this Gecko element belongs to link ${ancestor.ref}. Bring its window to the foreground and use element_press on ${ancestor.ref} to open the link.`);
	// Gecko can put Invoke on labels and nested images. An untyped group may be
	// a label even when focusable. Accept an explicit group or image with its
	// own advertised action and no ancestor that can own that action.
	// An associated HTML label with role="group" can still look like an
	// actionable group because these UIA attributes omit its label association.
	const explicitGroup = node.role === "group" && axAttribute(attributes, "AriaRole") === "STRING(group)";
	if (!ancestor && (node.role === "image" || explicitGroup) && node.actions?.some(action => action === "invoke" || action === "press"))
		return;
	throw new Error("InputFailed: Gecko does not expose a distinct activation target for this element. Ask the user to activate the intended control manually.");
}
const runtimeId = attributes => attributes.find(([name, value]) =>
	name === "RuntimeId" && /^ARRAY\(-?\d+(?:, -?\d+)*\)$/.test(value))?.[1];

function checkInputReady(ctx, s) {
	if (ctx.cancelled || ctx.over || performance.now() >= ctx.deadline)
		throw new Error(`Cancelled: ${ctx.name} stopped before sending ${ctx.name === "element_click" ? "pointer input" : "input"}`);
	checkEscape(s);
}

/** Find an integer screen point that UI Automation resolves to this element or its passive content. */
async function checkedClickPoint(ctx, s, node, ref, attributes, bounds, disabledError, target) {
	const gecko = isGecko(attributes);
	const scope = gecko ? target : refTargets.get(ref);
	// The hit-test and the original read can assign different refs to the same UIA element.
	const id = runtimeId(attributes);
	const hitsElement = async (x, y) => {
		checkInputReady(ctx, s);
		const seen = new Set();
		let hit = await s.axElementAt(scope ?? "desktop", x, y);
		if (gecko && (node.role === "link" || node.role === "group"))
			hit = await geckoContentOwner(s, hit, node.role) ?? hit;
		while (hit?.ref && !seen.has(hit.ref)) {
			const alternate = id && hit.role === node.role && hit.title === node.title;
			if (hit.ref === ref || (alternate && runtimeId(await s.axAttributes(hit.ref)) === id)) {
				if (hit.enabled === false) throw new Error(disabledError);
				return true;
			}
			// A host window alone does not identify the control under the pointer.
			if (hit.role === "window") break;
			// A separate control owns the hit even when disabled or when its label was hit.
			// A group may wrap passive content if it has no action of its own.
			const passive = PASSIVE_HIT_ROLES.has(hit.role) || (!gecko && hit.role === "group");
			if (!passive || hit.actions?.some(action => action !== "scrollintoview")) return false;
			seen.add(hit.ref);
			hit = await s.axParent(hit.ref);
		}
		return null;
	};
	let allMismatch = true;
	// The bounds have already been clipped to the window. Keep integer points inside even at fractional origins.
	const pointAt = (start, length, fraction) =>
		Math.max(Math.ceil(start), Math.min(Math.ceil(start + length) - 1, Math.floor(start + length * fraction)));
	// Try the centre first, then points well inside each edge and corner.
	for (const fy of [0.5, 0.125, 0.875]) {
		for (const fx of [0.5, 0.125, 0.875]) {
			const x = pointAt(bounds.x, bounds.width, fx);
			const y = pointAt(bounds.y, bounds.height, fy);
			let hit = await hitsElement(x, y);
			if (hit === true) {
				await sleep(CHROMIUM_HIT_SETTLE_MS);
				hit = await hitsElement(x, y);
				if (hit === true) return { point: { x, y } };
			}
			allMismatch &&= hit === false;
		}
	}
	return { allMismatch };
}

const exactWindow = (a, b) => !!a && !!b && String(a.id) === String(b.id) && a.pid !== undefined && a.pid === b.pid;

async function browserWindow(ctx, s, ref, attributes) {
	const probe = await getProbe(ctx).catch(() => undefined);
	const windows = probe && await snapshotWindows(probe);
	const scope = refTargets.get(ref);
	// A subtree read can return a ref even when the caller supplied a different window ID.
	const gecko = isGecko(attributes);
	const target = !gecko && /^[1-9]\d*$/.test(scope ?? "") ? scope
		: (await owningAxWindow(s, { ref }, attributes, windows, { verifyPid: gecko }))?.id;
	return { probe, target, owner: windows?.find(w => String(w.id) === target), windows };
}

/** Keep HWND/PID targeting exact; report unconfirmed foreground without vetoing input. */
async function withExactWindow(ctx, s, label, { probe, target, owner }, takeover, send, onTakeover) {
	if (!owner)
		throw new Error(`InputFailed: ${label} could not be identified; no input was sent. Find the element again in its window.`);
	const current = await snapshotWindows(probe);
	const window = current?.find(w => exactWindow(w, owner));
	if (!window)
		throw new Error(`InputFailed: ${label} is no longer available; no input was sent. Find the element again in its window.`);
	const previous = current.find(w => w.focused);
	if (takeover && !previous)
		ctx.verificationWarnings.push("The previous foreground window is unavailable; focus return cannot be verified.");
	const activate = takeover && !exactWindow(previous, owner);
	let focusReturn;
	let result;
	try {
		if (activate) {
			checkInputReady(ctx, s);
			try {
				await s.raiseWindow(target);
				focusReturn = { previousPid: previous?.pid };
				onTakeover?.(focusReturn);
			} catch (error) {
				if (!RAISE_REFUSED.test(error?.message ?? "")) throw error;
				if (ctx.call?.guardedSequence) throw error;
				ctx.verificationWarnings.push(`Windows did not confirm activation of window ${target}; input may reach another window.`);
			}
		}
		const win = window;
		if (takeover && !exactWindow((await snapshotWindows(probe))?.find(w => w.focused), owner)) {
			if (ctx.call?.guardedSequence) throw new Error(`InputFailed: ${label} lost foreground before dispatch; no input was sent`);
			ctx.verificationWarnings.push(`${label} does not hold confirmed foreground; input may reach another window.`);
		}
		result = await send(target, win);
	} finally {
		if (focusReturn && !ctx.over) {
			const now = await snapshotWindows(probe);
			let front = now?.find(w => w.focused);
			if (!ctx.over && exactWindow(front, owner) && now.some(w => exactWindow(w, previous))) {
				await s.raiseWindow(String(previous.id)).catch(() => {});
				front = (await snapshotWindows(probe))?.find(w => w.focused);
			}
			focusReturn.handedBack = exactWindow(front, previous);
			focusReturn.stayedOnTarget = exactWindow(front, owner);
			focusReturn.frontPid = front?.pid;
		}
	}
	return focusReturn && !onTakeover ? { ...result, focusReturn } : result;
}

/** Retry only a native AX guard that confirms the action was not sent. */
async function guardedAx(ctx, s, action) {
	try {
		return await action();
	} catch (error) {
		if (TAKEOVER === "refuse") throw error;
		const target = AX_FOREGROUND_REFUSED.exec(error?.message ?? "")?.[1];
		if (!target) throw error;
		const probe = await getProbe(ctx);
		const windows = await snapshotWindows(probe);
		const owner = windows?.find(w => String(w.id) === target);
		if (owner?.pid === undefined) throw error;
		// The native guard confirms this AX action sent nothing. A sequence may
		// now borrow the foreground once for its remaining foreground actions.
		if (ctx.call?.ensureTakeover) {
			if (!(await ctx.call.ensureTakeover())) throw new Error("NativeFeatureUnavailable: guarded foreground sequences require the bundled takeover-lease addon; nothing was sent for this step");
			checkInputReady(ctx, s);
			return action();
		}
		const window = { probe, target, owner };
		const send = () => withExactWindow(ctx, s, "the UI Automation window", window, true, () => {
			checkInputReady(ctx, s);
			return action();
		}, focus => { ctx.axTakeover = focus; });
		try {
			return await sendActivating(s, send);
		} catch (retry) {
			const msg = retry?.message ?? String(retry);
			if (ACTIVATE_REFUSED.test(msg))
				throw new Error(`${msg} (Windows' foreground lock refused it ${ACTIVATE_RETRY_MS.length + 1} times in a row).${await foregroundUnblock(ctx, target)}`);
			if (NO_FOREGROUND.test(msg))
				throw new Error(`${msg}. Takeover needs a foreground window to hand focus back to. Ask the user to bring the target window forward.`);
			throw retry;
		}
	}
}

async function clickBrowserElement(ctx, s, ref, attributes, engine, browser, opts) {
	const gecko = engine === "Gecko";
	const disabled = gecko ? GECKO_DISABLED : DISABLED_CLICK;
	const noPoint = gecko ? "InputFailed: no checked pointer point reaches the Gecko element. Ask the user to click the intended control manually." : UNCOVER_CLICK;
	return withExactWindow(ctx, s, `the ${engine} element's window`, browser, opts.takeover === true, async (target, win) => {
		const node = await s.axNode(ref);
		if (node.enabled === false) throw new Error(disabled);
		const bounds = intersectRects(node, win);
		if (!(bounds.width >= 1 && bounds.height >= 1)) throw new Error(noPoint);
		// Prepare the native frame before the hit-test, so a capture cannot interpose before the click.
		await framePoints(s, ctx, { target, frame: "window" }, [], win);
		let check;
		let failure;
		try {
			check = await checkedClickPoint(ctx, s, node, ref, attributes, bounds, disabled, target);
		} catch (error) {
			checkInputReady(ctx, s);
			const message = error?.message ?? String(error);
			if (!/^(?:AxFailed|AxUnsupported|AxUnconfirmed|Timeout):/.test(message)) throw error;
			failure = `Pointer verification failed: ${message}`;
		}
		const point = check?.point;
		if (!point) {
			const diagnostic = failure ?? (check?.allMismatch
				? `No checked pointer point reaches the ${engine} element`
				: `Pointer verification unavailable for the ${engine} element`);
			ctx.verificationWarnings.push(`${diagnostic}; using the centre of its visible bounds. The click may reach another control.`);
		}
		const intended = point ?? { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
		const [p] = await framePoints(s, ctx, { target, frame: "window" }, [{ x: intended.x - win.x, y: intended.y - win.y }], win);
		const current = (await snapshotWindows(browser.probe))?.find(w =>
			String(w.id) === target && (opts.takeover !== true || w.focused));
		if (!exactWindow(current, win) || ["x", "y", "width", "height"].some(key => current[key] !== win[key]))
			ctx.verificationWarnings.push(`The ${engine} element's window changed during the hit-test; pointer placement is unconfirmed.`);
		checkInputReady(ctx, s);
		return s.click(target, p.x, p.y, opts);
	});
}

async function requireGeckoForeground({ owner, probe }, action, windows) {
	if (!owner)
		throw new Error("InputFailed: the Gecko element's window could not be identified. Find the element again in its window.");
	if (TAKEOVER !== "refuse") return;
	const holder = (windows ?? await snapshotWindows(probe))?.find(w => w.focused);
	if (exactWindow(holder, owner)) return;
	const foreground = holder ? ` Foreground is currently held by ${describeWindow(holder)}.` : "";
	throw new Error(`${BG}Gecko's accessibility ${action} can bring its window to the foreground. The plugin's takeover setting is "refuse".${foreground} Ask the user to bring ${describeWindow(owner)} to the foreground before retrying.`);
}

const unconfirmedBrowserValue = (cause, note = "") =>
	new Error(`ValueUnconfirmed: ${cause}${note} The write may have landed. Re-read the intended field before retrying.`);
const INPUT_STOP = /^(?:UserStopped|Cancelled):/;
const BROWSER_NON_VALUE_ROLES = new Set(["button", "checkbox", "group", "link", "list", "listitem", "radio"]);
const CHROMIUM_VALUE_SETTLE_MS = 250;

const valueWriteCancelled = (started, note = "") => new Error(started
	? `Cancelled: element_set_value was cancelled after the write started. It may have applied.${note}`
	: `Cancelled: element_set_value was cancelled before writing. Nothing was sent.${note}`);

function checkValueWriteStop(ctx, s) {
	// The request handler acknowledges Escape only when it can report it to the caller.
	checkEscape(s, !!ctx.valueWriteStarted, false);
	if (ctx.cancelled)
		throw valueWriteCancelled(!!ctx.valueWriteStarted);
}

function writeAxValue(ctx, s, ref, value) {
	return guardedAx(ctx, s, async () => {
		checkValueWriteStop(ctx, s);
		if (ctx.over || performance.now() >= ctx.deadline) throw valueWriteCancelled(false);
		ctx.valueWriteStarted = true;
		try {
			await s.axSetValue(ref, value);
		} catch (error) {
			if (AX_FOREGROUND_REFUSED.test(error?.message ?? "")) ctx.valueWriteStarted = false;
			throw error;
		}
	});
}

async function browserValueTarget(ctx, s, ref, attributes) {
	const id = runtimeId(attributes);
	if (!id || ctx.over || performance.now() >= ctx.deadline) return;
	try {
		const known = ctx.call?.knownWindow;
		const windows = known && refTargets.get(ref) === String(known.id)
			? [known]
			: await snapshotWindows(await getProbe(ctx));
		const owner = await owningAxWindow(s, { ref }, attributes, windows, { verifyPid: true });
		checkValueWriteStop(ctx, s);
		if (owner) return { window: owner.window, id };
	} catch (error) {
		const message = error?.message ?? "";
		if (INPUT_STOP.test(message) || WORKER_STUCK.test(message)) throw error;
	}
}

async function compareBrowserValue(ctx, s, ref, attributes, value) {
	const target = await browserValueTarget(ctx, s, ref, attributes);
	if (target) return win32Values.compare(target.window, target.id, value, Math.floor(ctx.deadline - performance.now()));
}

async function watchChromiumValue(ctx, s, ref, attributes, value) {
	const target = await browserValueTarget(ctx, s, ref, attributes);
	if (!target) return;
	const watch = win32Values.watch(target.window, target.id, value, Math.floor(ctx.deadline - performance.now()), ctx.call?.observeMs);
	if (!watch) return;
	ctx.stopValueWatch = watch.stop;
	if (await watch.ready) return watch;
}

async function setBrowserValue(ctx, s, ref, value, attributes, engine) {
	const gecko = engine === "Gecko";
	const node = await enabledBrowserNode(s, ref, attributes, gecko ? GECKO_DISABLED : CHROMIUM_VALUE_DISABLED);
	checkValueWriteStop(ctx, s);
	const protectedField = axAttribute(attributes, "IsPassword") === "BOOL(true)";
	const unsupported = `AxUnsupported: this ${engine} control does not expose a writable value. Ask the user to make the change in an editable control.`;
	if (BROWSER_NON_VALUE_ROLES.has(node.role) || PASSIVE_HIT_ROLES.has(node.role))
		throw new Error(unsupported);

	let watch;
	if (!gecko && !protectedField && runtimeId(attributes)) {
		// A matching snapshot can predate a renderer update. Give the observer a
		// chance to see that update when establishing the pre-write baseline.
		if ((node.value ?? "") === value && ctx.deadline - performance.now() > 2 * CHROMIUM_VALUE_SETTLE_MS) {
			await sleep(CHROMIUM_VALUE_SETTLE_MS);
			checkValueWriteStop(ctx, s);
		}
		try { watch = await watchChromiumValue(ctx, s, ref, attributes, value); }
		catch (error) {
			checkValueWriteStop(ctx, s);
			const message = error?.message ?? String(error);
			if (!/^Timeout:/.test(message) || ctx.over || performance.now() >= ctx.deadline || s.exited === true) throw error;
			ctx.stopValueWatch?.();
			ctx.stopValueWatch = undefined;
			ctx.verificationWarnings.push(`Optional Chromium value observation timed out; the field remains unverified: ${message}`);
		}
		if ("refreshEscapeStops" in s) await s.refreshEscapeStops();
	}
	if (gecko) await requireGeckoForeground(await browserWindow(ctx, s, ref, attributes), "value write");
	ctx.browserWriteEngine = engine;
	try {
		await writeAxValue(ctx, s, ref, value);
		ctx.valueWriteAt = performance.now();
	} catch (error) {
		const message = error?.message ?? String(error);
		if (INPUT_STOP.test(message)) throw error;
		checkValueWriteStop(ctx, s);
		if (!ctx.valueWriteStarted || WORKER_STUCK.test(message)) throw error;
		if (/^AxFailed: UI Automation failed: Cannot call SetValue on read[- ]only value/i.test(message)) {
			if (gecko && !protectedField && node.value === value) {
				const matches = await compareBrowserValue(ctx, s, ref, attributes, value);
				checkValueWriteStop(ctx, s);
				if (matches) return [text(`${ref} already has the requested value. No write was needed.`)];
			}
			throw new Error(`AxUnsupported: the ${engine} field is read-only. Ask the user to make the change in an editable control.`);
		}
		if (/^(?:AxUnsupported:|AxFailed: field has no writable value pattern\b)/i.test(message))
			throw new Error(unsupported);
	}
	checkValueWriteStop(ctx, s);
	if (protectedField)
		throw unconfirmedBrowserValue(`the ${engine} field is protected and its value cannot be verified through accessibility.`);

	if (watch) {
		const result = await watch.finish();
		checkValueWriteStop(ctx, s);
		if (result === "confirmed")
			return [text(`value set on ${ref}; verified with a responsive renderer and a fresh UI Automation read`)];
		if (result === "reverted")
			throw unconfirmedBrowserValue("the Chromium field reverted from the requested value during readback.");
		if (result === "different")
			throw unconfirmedBrowserValue("UI Automation observed a different value on the Chromium field after the write attempt. The page may have reverted the write.");
		throw unconfirmedBrowserValue(`UI Automation could not establish that the Chromium renderer responded after the write attempt${watch.reason ? ` (check: ${watch.reason}${Object.entries(watch.timing ?? {}).map(([k, v]) => `, ${k} ${v}`).join("")})` : ""}.`);
	}

	// UI Automation can accept a setter even if a page rejects or immediately reverts it.
	const confirmed = [text(`value set on ${ref}; verified with accessibility`)];
	// Chromium samples without a value observer are diagnostic only.
	let observedDifferentValue = (node.value ?? "") !== value;
	let latest;
	let sawRequested = false;
	let matched = false;
	let reverted = false;
	for (const delay of [0, 30, 70, 150]) {
		if (ctx.over || performance.now() + delay >= ctx.deadline) break;
		if (delay) await sleep(delay);
		checkValueWriteStop(ctx, s);
		if (ctx.over || performance.now() >= ctx.deadline) break;
		const current = await s.axNode(ref).catch(error => {
			const message = error?.message ?? "";
			if (INPUT_STOP.test(message) || WORKER_STUCK.test(message)) throw error;
		});
		checkValueWriteStop(ctx, s);
		if (current?.value !== undefined && current.value !== value) {
			observedDifferentValue = true;
			if (sawRequested) reverted = true;
		}
		const matches = observedDifferentValue && current?.value === value;
		if (gecko && matches && matched && !reverted) return confirmed;
		if (matches) sawRequested = true;
		matched = matches;
		latest = current;
	}
	if (gecko && !reverted && value === "" && observedDifferentValue && latest && latest.value === undefined) {
		const cleared = await compareBrowserValue(ctx, s, ref, attributes, value);
		checkValueWriteStop(ctx, s);
		if (cleared) return confirmed;
	}

	if (reverted) throw unconfirmedBrowserValue(`the ${engine} field reverted from the requested value during readback.`);
	if (latest?.value !== undefined && latest.value !== value) {
		const cause = latest.value === node.value
			? `the ${engine} field retained its previous value after the write attempt. The page may have reverted the write.`
			: `the ${engine} field contains a different value after the write attempt.`;
		throw unconfirmedBrowserValue(cause);
	}
	if (!observedDifferentValue && latest?.value === value)
		throw unconfirmedBrowserValue(`the ${engine} readback still matches its pre-write value and does not establish a fresh result.`);
	throw unconfirmedBrowserValue(`the requested value could not be verified on the ${engine} field.`);
}

async function typeInGecko(ctx, s, ref, value, attributes, opts) {
	await enabledBrowserNode(s, ref, attributes, GECKO_DISABLED);
	const canTakeOver = TAKEOVER !== "refuse" && opts.takeover !== false;
	if (canTakeOver && axAttribute(attributes, "IsKeyboardFocusable") !== "BOOL(true)")
		ctx.verificationWarnings.push("The Gecko element is not confirmed keyboard-focusable; typing may reach another control.");
	const browser = await browserWindow(ctx, s, ref, attributes);
	return input(ctx, s, "element_type", "element", opts, async send => {
		if (send.takeover !== true)
			throw new Error(`${BG}${browser.target ? `window ${browser.target}'s` : "the"} Gecko element needs system keystrokes; nothing was sent`);
		return withExactWindow(ctx, s, "the Gecko element's window", browser, true, async (target, win) => {
			const focusFailure = error => {
				checkInputReady(ctx, s);
				const message = error?.message ?? String(error);
				if (!/^(?:AxFailed|AxUnsupported|AxUnconfirmed|Timeout):/.test(message)) throw error;
				ctx.verificationWarnings.push(`Focus verification failed: ${message}`);
			};
			checkInputReady(ctx, s);
			await s.axFocus(ref).catch(focusFailure);
			if (!exactWindow((await snapshotWindows(browser.probe))?.find(w => w.focused), win))
				ctx.verificationWarnings.push("The Gecko window lost confirmed foreground while focusing; typing may reach another window.");
			const focused = await s.axFocused().catch(focusFailure);
			const id = runtimeId(attributes);
			if (!focused?.ref || (focused.ref !== ref && (!id || runtimeId(await s.axAttributes(focused.ref).catch(focusFailure) ?? []) !== id)))
				ctx.verificationWarnings.push("Gecko did not confirm focus on the requested element; typing may reach another control.");
			checkInputReady(ctx, s);
			return s.typeText(target, value, send);
		});
	});
}

function overlap(a, b) {
	const { width, height } = intersectRects(a, b);
	return width * height;
}

function cropOrigin(preferred, visibleStart, visibleSize, sourceSize) {
	const alignedEnd = visibleStart + visibleSize - sourceSize;
	const min = Math.min(visibleStart, alignedEnd);
	const max = Math.max(visibleStart, alignedEnd);
	return Math.min(max, Math.max(min, preferred));
}

/**
 * Issue #22: a window capture that comes back as one flat colour (GPU-composited
 * windows such as Electron apps). When nothing covers that window, the frame is
 * rebuilt from display pixels at its bounds, read on the probe session so the
 * main session's display input frames stay as they were. Otherwise the result
 * marks the result blank-uncertain and explains why. Input coordinates stay
 * those of the window frame.
 */
export async function unblank(openProbe, target, frame) {
	const id = String(target).replace(/^window:/, "");
	const usable = { frame, usability: "usable" };
	const uncertain = note => ({ frame, usability: "blank-uncertain", note });
	if (!/^\d+$/.test(id) || frame.screenLocked || frame.covered) return usable;
	let img;
	try {
		img = decodePng(frame.data);
	} catch {} // A corrupt PNG can throw during decompression.
	if (!img) return uncertain("The window image could not be decoded to check for a blank capture.");
	if (!isUniform(img)) return { ...usable, pixels: img };
	const hint = "blank: window capture returned one flat colour, which GPU-drawn windows (Electron, Chromium) often do";
	const keep = reason => uncertain(`${hint}. ${reason}`);
	try {
		const probe = await openProbe();
		const windows = await probe.listWindows();
		const at = windows.findIndex(x => String(x.id) === id);
		if (at < 0) return keep("The window is unavailable, so this is the original frame.");
		const w = windows[at];
		const displays = await probe.listDisplays();
		const d = displays.reduce((best, x) => (overlap(x, w) > (best ? overlap(best, w) : 0) ? x : best), undefined);
		if (!d) return keep("The window is outside the available displays, so this is the original frame.");

		const shot = await probe.capture(`display:${d.id}`, { maxWidth: d.pixelWidth ?? d.width, maxHeight: d.pixelHeight ?? d.height });
		if (shot.screenLocked) return keep("The screen is locked, so this is the original frame.");
		const after = await probe.listWindows();
		const now = after.findIndex(x => String(x.id) === id);
		const moved = now < 0 || ["x", "y", "width", "height"].some(key => after[now][key] !== w[key]);
		if (moved)
			return keep("The window moved while its screen pixels were read, so this is the original frame.");

		const screen = decodePng(shot.data);
		if (!screen) return keep("The screen image could not be decoded, so this is the original frame.");
		const kx = screen.width / d.width, ky = screen.height / d.height;
		const left = Math.round((w.x - d.x) * kx), top = Math.round((w.y - d.y) * ky);
		const right = Math.round((w.x + w.width - d.x) * kx);
		const bottom = Math.round((w.y + w.height - d.y) * ky);
		if (Math.max(-left, -top, right - screen.width, bottom - screen.height) > 16)
			return keep("The window extends too far past the display, so this is the original frame.");
		const bw = right - left, bh = bottom - top;
		const width = frame.sourceWidth ?? bw, height = frame.sourceHeight ?? bh;
		if (Math.abs(bw - width) > 24 || Math.abs(bh - height) > 24)
			return keep(`Its bounds (${bw}x${bh}) and its captured size (${width}x${height}) disagree, so this is the original frame.`);

		const onScreen = intersectRects({ x: left, y: top, width: bw, height: bh }, { x: 0, y: 0, width: screen.width, height: screen.height });
		// If the native size excludes the invisible border, align it inside the visible bounds.
		// Otherwise keep the clipped offsets in the native frame and fill them from the original.
		const x = cropOrigin(left + Math.round((bw - width) / 2), onScreen.x, onScreen.width, width);
		const y = cropOrigin(top, onScreen.y, onScreen.height, height);
		const rect = { x, y, width, height };
		const sample = intersectRects(rect, onScreen);
		if (!sample.width || !sample.height)
			return keep("The captured bounds do not intersect the display, so this is the original frame.");
		// Check only the pixels that will be copied, excluding any invisible border.
		// Front-to-back snapshots can still miss an overlay that is unlisted or
		// appears only during the screen read.
		const sampledBounds = {
			x: d.x + sample.x / kx, y: d.y + sample.y / ky,
			width: sample.width / kx, height: sample.height / ky,
		};
		const covers = (list, index) => list.slice(0, index).filter(x => overlap(x, sampledBounds) > 0);
		const above = covers(windows, at);
		if (above.length)
			return keep(`Other windows cover part of it (${above.map(describeWindow).join("; ")}), so its screen pixels would show them. Use ax_tree, or ask the user to uncover it.`);
		if (covers(after, now).length)
			return keep("The window was covered while its screen pixels were read, so this is the original frame.");

		const solidNote = "The visible screen pixels are one flat colour, so this may be its real content.";
		if (isUniform(screen, 2, sample)) return keep(solidNote);

		const rgba = Buffer.alloc(width * height * 4, img.rgba.subarray(0, 4));
		for (let row = sample.y; row < sample.y + sample.height; row++) {
			const src = (row * screen.width + sample.x) * 4;
			const dst = ((row - y) * width + sample.x - x) * 4;
			screen.rgba.copy(rgba, dst, src, src + sample.width * 4);
		}
		const crop = { width, height, rgba };
		const out = width === img.width && height === img.height
			? crop
			: cropScale(crop, { x: 0, y: 0, width, height }, img.width, img.height);
		if (out !== crop && isUniform(out))
			return keep("The screen crop is one flat colour at the requested size, so this is the original frame.");
		return {
			frame: { ...frame, data: encodePng(out) },
			usability: "usable",
			pixels: out,
			note: `${hint}, so this image uses screen pixels from display ${d.id} at the window's bounds. Anything drawn over the window during the read would show. Input coordinates are still this window's frame.`,
		};
	} catch (error) {
		const message = error?.message ?? String(error);
		if (WORKER_STUCK.test(message) || /^(?:Cancelled|Canceled|UserStopped|Timeout):/.test(message)
			|| ["AbortError", "TimeoutError"].includes(error?.name)) throw error;
		return keep(`Reading the screen pixels failed (${message}), so this is the original frame.`);
	}
}

async function captionTitle(ctx, target) {
	if (isScreen(target)) return;
	const remaining = ctx.deadline - performance.now();
	if (remaining <= 0) return;
	const probe = await getProbe(ctx).catch(() => undefined);
	const windows = probe && await snapshotWindows(probe, Math.min(remaining, 250));
	return windows?.find(window => String(window.id) === target)?.title;
}

function frameCaption(target, title, width, height, view, { id, base, supersedes } = {}) {
	const cleaned = title?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
	const shortTitle = cleaned?.length > 56 ? cleaned.slice(0, 55).replace(/[\uD800-\uDBFF]$/, "") + "…" : cleaned;
	return `Caption: ${target}${shortTitle ? ` "${shortTitle.replace(/"/g, "'")}"` : ""} ${width}x${height} ${view}` +
		`${id ? `; frame: ${id}` : ""}${base ? `; base: ${base}` : ""}; supersedes: ${supersedes ?? "none"}`;
}

const captionRegion = ({ x, y, width, height }) => `${width}x${height}@${x},${y}`;
const captionStatus = frame => frame.screenLocked ? " (locked)" : frame.covered ? " (covered)" : "";

function imageContent(frame, label, note, caption) {
	const scaled = frame.width !== frame.sourceWidth || frame.height !== frame.sourceHeight;
	const lines = [
		`${label} ${frame.target} ${frame.width}x${frame.height}${scaled ? ` (scaled from ${frame.sourceWidth}x${frame.sourceHeight})` : ""}; input coordinate frame ${frame.coordinateWidth}x${frame.coordinateHeight}`,
		caption,
	];
	if (frame.region)
		lines.push(`zoom of region ${JSON.stringify(frame.region)}; keep using the full screenshot's coordinates for input, not zoom pixels`);
	if (frame.screenLocked) lines.push(LOCKED_NOTE);
	if (frame.covered) lines.push("covered: the window was fully covered; the frame may be stale, do not verify changes from it");
	if (note) lines.push(note);
	lines.push(imageCostLine(frame.width, frame.height));
	return [
		text(lines.join("\n")),
		{ type: "image", data: Buffer.from(frame.data).toString("base64"), mimeType: "image/png" },
	];
}

function screenshotGeometry(frame) {
	const { target, width, height, sourceWidth, sourceHeight, coordinateWidth, coordinateHeight, displays = [] } = frame;
	return JSON.stringify([
		target, width, height, sourceWidth, sourceHeight, coordinateWidth, coordinateHeight,
		displays.map(d => [
			d.id, d.width, d.height, d.scale, d.pixelWidth, d.pixelHeight,
			...(isScreen(target) ? [d.x, d.y, d.pixelX, d.pixelY] : []),
		]),
	]);
}

function inputFrameState(session, target) {
	let frames = inputFrames.get(session);
	if (!frames) inputFrames.set(session, frames = new Map());
	let state = frames.get(target);
	if (!state) frames.set(target, state = {});
	return state;
}

function rememberInputFrame(state, frame, options, window) {
	const bounds = window ?? frame.displays?.find(display => String(display.id) === String(frame.target));
	state.frame = {
		coordinateWidth: frame.coordinateWidth,
		coordinateHeight: frame.coordinateHeight,
		windowWidth: bounds?.width ?? frame.sourceWidth,
		windowHeight: bounds?.height ?? frame.sourceHeight,
		options,
		geometry: screenshotGeometry(frame),
	};
	return state.frame;
}

function rememberScreenshot(session, frame, options, id, geometry) {
	let entries = screenshotBaselines.get(session);
	if (!entries) screenshotBaselines.set(session, entries = new Map());
	entries.delete(frame.target);
	if (frame.screenLocked || frame.covered) return;
	entries.set(frame.target, { id, data: frame.data, geometry, options });
	// Keep recent compressed baselines bounded in long-running sessions.
	let remainingBytes = 64 * 1024 * 1024;
	let remainingFrames = 32;
	for (const [target, entry] of [...entries].reverse()) {
		remainingBytes -= entry.data.byteLength;
		if (remainingBytes < 0 || --remainingFrames < 0) entries.delete(target);
	}
}

async function fullScreenshot(session, ctx, target, options, { reason, axOptions } = {}) {
	const state = inputFrameState(session, target);
	state.requestedCaps = options;
	const { capture, accessibility } = axOptions
		? await session.observe(target, options, axOptions)
		: { capture: await session.capture(target, options) };
	const inputFrame = rememberInputFrame(state, capture, options);
	if (axOptions) noteTree(target, accessibility);
	const { frame, usability, note } = await unblank(() => getProbe(ctx), target, capture);
	const title = await captionTitle(ctx, target);
	if (ctx.over) return axOptions ? [treeContent(accessibility)] : [];
	const count = (fullFrameCounts.get(target) ?? 0) + 1;
	fullFrameCounts.set(target, count);
	const id = `f${count}`;
	const blank = usability === "blank-uncertain";
	const status = blank ? " (blank-uncertain)" : captionStatus(frame);
	const supersedes = status ? undefined : state.lastUsableId;
	if (!status) state.lastUsableId = id;
	// Keep tracking the native input geometry, but do not replace the last usable pixels.
	if (!blank) {
		inputFrame.id = id;
		rememberScreenshot(session, frame, options, id, inputFrame.geometry);
	}
	const content = imageContent(frame, "screenshot", [reason, note].filter(Boolean).join("\n"),
		frameCaption(target, title, frame.width, frame.height, `full${status}`, { id, supersedes }));
	if (axOptions) {
		content.push(treeContent(accessibility));
	}
	return content;
}

async function changesScreenshot(session, ctx, args) {
	const { target } = args;
	const baseline = screenshotBaselines.get(session)?.get(target);
	const state = inputFrameState(session, target);
	const options = caps(args, baseline?.options ?? state.frame?.options ?? state.requestedCaps);
	const full = reason => fullScreenshot(session, ctx, target, options, { reason });
	if (!baseline) return full("No earlier full frame for this target. Returning a full screenshot.");

	// A full capture updates the native input frame of its session. Compare on the
	// probe, and only refresh the main frame when returning a full image.
	const probe = await getProbe(ctx);
	const { frame, usability, note, pixels } = await unblank(() => probe, target, await probe.capture(target, options));
	if (frame.screenLocked || frame.covered)
		return full("The comparison frame is locked or covered. Returning a full screenshot.");
	if (usability === "blank-uncertain")
		return full("The comparison frame was blank-uncertain. Returning a full screenshot.");
	if (baseline.geometry !== screenshotGeometry(frame) || baseline.geometry !== state.frame?.geometry)
		return full("The target size, scale, or display layout changed. Returning a full screenshot.");
	const delta = screenshotDelta(baseline.data, frame.data, frame.coordinateWidth, frame.coordinateHeight, pixels);
	if (delta.unreadable) return full("A frame could not be compared. Returning a full screenshot.");
	if (delta.full) return full("The changed region covers most of the frame. Returning a full screenshot.");
	const input = `input coordinate frame ${frame.coordinateWidth}x${frame.coordinateHeight}`;
	const summary = delta.rect
		? `changes ${target} ${JSON.stringify(delta.rect)}; ${input}\nAdd the crop's x,y to points in the image for input.`
		: `no change for ${target}; ${input}`;
	const title = await captionTitle(ctx, target);
	const caption = frameCaption(target, title, frame.width, frame.height,
		delta.rect ? `changes ${captionRegion(delta.rect)}` : "no change", { base: baseline.id });
	return [
		text([summary, caption, note, delta.rect && imageCostLine(delta.rect.width, delta.rect.height)].filter(Boolean).join("\n")),
		...(delta.data ? [{ type: "image", data: delta.data.toString("base64"), mimeType: "image/png" }] : []),
	];
}

function treeContent(snap) {
	const lines = [snap.text || "(empty tree)"];
	lines.push(`nodes=${snap.nodeCount ?? "?"}${snap.truncated ? " (truncated: raise maxNodes/maxDepth or use ax_find)" : ""}`);
	if (snap.covered) lines.push("covered: the window was fully covered; the tree may be stale");
	return text(lines.join("\n"));
}

export function treeFrames(snap, { target = "window", title } = {}) {
	const plain = treeContent(snap);
	const layout = layoutAxFrames(snap.text || "(empty tree)", IMAGE_MAX_EDGE);
	if (!layout) return [text(plain.text + "\nThe configured image max edge is too small for AX frames; returned text.")];
	const { pages, pageSizes, refCount, totalRefCount, pageCount, totalPixels, shownTextChars } = layout;
	const summaryFor = (refs, sizes) => {
		const count = sizes.length;
		const lines = [
			["nodes=" + (snap.nodeCount ?? "?"), "refs=" + refs, "frames=" + count].join(" "),
			"Use ax_find to confirm exact refs before acting. Use format: text for exact text or Unicode labels.",
		];
		if (count < pageCount)
			lines.push("Page cap: showing " + count + " of " + pageCount +
				" pages. Use format: text for the rest, raise maxNodes if truncated, or query a subtree with ax_find within.");
		if (snap.truncated) lines.push("truncated: raise maxNodes/maxDepth or use ax_find");
		if (snap.covered) lines.push("covered: the window was fully covered; the tree may be stale");
		return lines.join("\n");
	};
	const pageText = ({ width, height }, index) => [
		frameCaption(target, title, width, height, `AX tree page ${index + 1}/${pageCount}${snap.covered ? " (covered)" : ""}`),
		`Page ${index + 1}: ${imageCostLine(width, height)}`,
	].join("\n");
	const textTokens = value => Array.from(value).length / 4;
	const responseTokens = (summary, sizes) => textTokens(summary + "\n" + sizes.map(pageText).join("\n"));
	const fallback = (frames, plainTokens, shownOnly = false) =>
		[text(plain.text + "\nFrames would cost ≈" + Math.ceil(frames) + " tokens vs ≈" +
			Math.ceil(plainTokens) + " as text" + (shownOnly ? " for the shown nodes" : "") + "; returned text.")];
	const fullFrameTokens = estimateImageTokens(totalPixels) + responseTokens(summaryFor(totalRefCount, pageSizes), pageSizes);
	const fullTextTokens = textTokens(plain.text);
	if (fullFrameTokens >= fullTextTokens) return fallback(fullFrameTokens, fullTextTokens);
	const summary = summaryFor(refCount, pages);
	if (pages.length < pageCount) {
		const shownFrameTokens = estimateImageTokens(pages.reduce((sum, page) => sum + page.width * page.height, 0)) + responseTokens(summary, pages);
		if (shownFrameTokens >= shownTextChars / 4) return fallback(shownFrameTokens, shownTextChars / 4, true);
	}
	return [
		text(summary),
		...pages.flatMap((page, index) => [text(pageText(page, index)),
			{ type: "image", data: renderAxFrame(page).toString("base64"), mimeType: "image/png" }]),
	];
}

/** Results ax_find reads from native before ranking, so an exact match past the caller's limit is still found. */
const FIND_POOL = 200;
/** element_set_value errors after which typed input is tried: the write did not stick or is not supported. */
const SET_VALUE_RETRY = /but the field now reads|^AxUnsupported|UI Automation failed/;
const same = (actual, wanted) => String(actual ?? "").trim().toLowerCase() === String(wanted).trim().toLowerCase();

function findQuery(a) {
	const q = pick(a, ["role", "title", "value", "limit"]);
	if (a.title !== undefined || a.value !== undefined) q.limit = Math.max(FIND_POOL, a.limit ?? 0);
	return q;
}

/** Exact title/value matches first (or only, with exact), then the caller's limit. */
function rankFound(a, nodes) {
	if (a.title === undefined && a.value === undefined) return nodes;
	const exact = n => (a.title === undefined || same(n.title, a.title)) && (a.value === undefined || same(n.value, a.value));
	const ranked = a.exact ? nodes.filter(exact) : [...nodes.filter(exact), ...nodes.filter(n => !exact(n))];
	return a.limit === undefined ? ranked : ranked.slice(0, a.limit);
}

/** A whole-window ax_find slower than this suggests within. */
const SLOW_FIND_MS = Number(process.env.PAOTUI_SLOW_FIND_MS ?? 1000);
/** Most nodes subtreeQuery reads before it stops, so a huge container cannot run past the call deadline. */
const SUBTREE_MAX = 3000;
const has = (field, text) => text === undefined || String(field ?? "").toLowerCase().includes(String(text).toLowerCase());
const compactRole = role => String(role ?? "").toLowerCase().replace(/[ _-]/g, "");
const queryRole = role => role === "radiobutton" ? "radio" : role;

function hasRole(node, wanted) {
	if (!wanted) return false;
	const printed = queryRole(compactRole(node.role));
	if (printed === wanted) return true;
	// UIA calls the container Tab and the item TabItem; "tab" names the item.
	return !(wanted === "tab" && printed === "tabgroup") && queryRole(compactRole(node.nativeRole)) === wanted;
}
/**
 * ax_find inside one container: a breadth-first walk of its descendants with the
 * native query's matching (role equal, title/value case-insensitive substrings).
 * Each node costs a few ms, so a small container answers far faster than a window walk.
 */
async function subtreeQuery(s, ref, q) {
	const role = q.role ? queryRole(compactRole(q.role)) : undefined;
	const limit = Math.min(q.limit ?? 100, 5000);
	if (limit <= 0) return [];
	const found = [];
	const queue = [ref];
	const seen = new Set(queue);
	for (let i = 0; i < queue.length; i++) {
		for (const n of (await s.axChildren(queue[i])) ?? []) {
			if (seen.has(n.ref)) continue;
			if (seen.size > SUBTREE_MAX) return found;
			seen.add(n.ref);
			if ((role === undefined || hasRole(n, role)) && has(n.title, q.title) && has(n.value, q.value)) {
				found.push(n);
				if (found.length === limit) return found;
			}
			if (n.childCount > 0) queue.push(n.ref);
		}
	}
	return found;
}

/** Apps whose spreadsheet grids can briefly report no value right after a write. */
const GRID_APPS = /excel|xlmain|libreoffice calc|soffice|scalc|spreadsheet|google sheets/i;
/** True when the target is a spreadsheet grid window, or when that cannot be told (keep the retry then). */
async function isGridWindow(ctx, target) {
	if (isScreen(target)) return true;
	const list = await snapshotWindows(await getProbe(ctx)).catch(() => undefined);
	const w = list?.find(x => String(x.id) === String(target));
	if (!w) return true;
	return GRID_APPS.test(`${w.app ?? ""} ${w.title ?? ""} ${w.className ?? ""}`);
}

/** Other windows of the target's process (popups, menus, dialogs), newest first, at most five. */
async function siblingWindows(ctx, target) {
	const list = await snapshotWindows(await getProbe(ctx));
	const pid = list?.find(w => String(w.id) === String(target))?.pid;
	if (pid === undefined) return [];
	return list.filter(w => w.pid === pid && String(w.id) !== String(target)).reverse().slice(0, 5);
}

const noteTree = (target, snap) => noteRefs(target, Array.from(String(snap.text ?? "").matchAll(/\[ref=(e\d+)\]/g), m => m[1]));

const defaultCaps = { maxWidth: MAX_W, maxHeight: MAX_H };
const caps = (a, previous) => {
	if (a.detail !== undefined && a.detail !== "full" && a.detail !== "low")
		throw new Error('InvalidArguments: detail must be "full" or "low"');
	return captureCaps(a, defaultCaps, previous, IMAGE_MAX_EDGE);
};
const axOpts = a => pick(a, ["maxDepth", "maxNodes", "all"]);
const CAPS_PROPS = {
	maxWidth: int(`Max delivered width (default ${MAX_W}).`),
	maxHeight: int(`Max delivered height (default ${MAX_H}).`),
	detail: { ...str("Use low for verification images bounded by 1024×576 or full for the normal bounds. The configured image max edge also applies."), enum: ["full", "low"] },
};
const AX_PROPS = {
	maxDepth: int("Maximum tree depth."),
	maxNodes: int("Maximum node count."),
	all: bool("Include nodes normally pruned as uninteresting."),
};


// ---------- catalogue ----------
// ---------- live perception, cached lookups, guarded sequences and gestures ----------
const liveHub = new LiveHub({
	session: () => openSession("live", CALL_MS),
	prepareSession: () => openSession("prepare", AX_MS),
	resetPrepare: () => dropSession("prepare", 0),
	listWindows: async () => snapshotWindows(await openSession("probe", CALL_MS)),
	release: () => Promise.all([dropSession("live"), dropSession("prepare")]),
});
const axCache = new AxCache();
let liveStream;
liveHub.on("invalidate", (target, reasons) => {
	axCache.invalidate(target);
	liveStream?.publish({ type: "invalidate", target, reasons, at: Date.now() });
});
liveHub.on("frame", (target, f) => {
	liveStream?.publish({
		type: "frame", kind: "live", target, seq: f.seq, epoch: f.epoch, startedAt: f.startedAt, at: f.at, width: f.width, height: f.height,
		regions: f.regions, blank: f.blank, covered: f.covered, window: f.window,
	}, f.png);
});
onMainDropped(() => axCache.clear());

const scaleOf = f => ({ x: f.window ? f.window.width / f.width : 1, y: f.window ? f.window.height / f.height : 1 });
const toWindowRect = (r, s) => ({ x: Math.round(r.x * s.x), y: Math.round(r.y * s.y), width: Math.round(r.width * s.x), height: Math.round(r.height * s.y) });
const unionRect = rects => {
	const x = Math.min(...rects.map(r => r.x)), y = Math.min(...rects.map(r => r.y));
	return { x, y, width: Math.max(...rects.map(r => r.x + r.width)) - x, height: Math.max(...rects.map(r => r.y + r.height)) - y };
};

/** The window row of a target, for identity checks without a live watcher. */
async function windowRow(ctx, target) {
	const list = await snapshotWindows(await getProbe(ctx));
	return list?.find(w => String(w.id) === String(target));
}

const centre = n => ({ x: Math.round(n.x + n.width / 2), y: Math.round(n.y + n.height / 2) });
const lookupQuery = f => pick(f, ["role", "title", "value", "exact", "within"]);

/**
 * Resolve a query to one element. By default this is a full search: only it can
 * show that no second match (a duplicate target) or better-ranked match appeared
 * since an earlier lookup, and UI Automation offers no change signal that proves
 * a tree unchanged. With reuse (ax_find cache: true, an explicit opt-in) it tries
 * a validated cache hit, then a scoped reacquisition at the old position, before
 * searching. Returns { node, via, ms, count } or { node: undefined, ambiguous }.
 */
async function resolveElement(ctx, s, target, query, { nth, whole = false, reuse = false } = {}) {
	const t0 = performance.now();
	const q = lookupQuery(query);
	const watcher = liveHub.get(target);
	const entry = reuse && nth === undefined ? axCache.get(target, q) : undefined;
	if (entry) {
		const sameEpoch = watcher ? entry.epoch === watcher.epoch : sameWindow(entry.window, await windowRow(ctx, target));
		if (sameEpoch) {
			const node = await s.axNode(entry.ref).catch(() => undefined);
			if (node && nodeMatches(node, q) && sameBounds(node, entry.node)) {
				axCache.stats.hits++;
				return { node: { ...node, ref: node.ref ?? entry.ref }, via: "cache", ms: performance.now() - t0, count: 1 };
			}
			// Scoped reacquisition: ask what is now at the old centre.
			if (entry.node.width > 0 && entry.node.height > 0) {
				const c = centre(entry.node);
				const hit = await s.axElementAt(target, c.x, c.y).catch(() => undefined);
				if (hit?.ref && nodeMatches(hit, q)) {
					axCache.stats.reacquired++;
					axCache.set(target, q, hit, entry.window, entry.epoch);
					noteRefs(target, [hit.ref]);
					return { node: hit, via: "reacquired", ms: performance.now() - t0, count: 1 };
				}
			}
		}
		axCache.stats.stale++;
		axCache.drop(target, q);
	} else axCache.stats.misses++;
	axCache.stats.full++;
	const found = q.within === undefined ? await s.axQuery(target, findQuery(q)) : await subtreeQuery(s, q.within, findQuery(q));
	const ranked = rankFound(whole ? { ...q, limit: query.limit } : q, found);
	noteRefs(target, ranked.map(n => n.ref));
	// Exact matches outrank substring ones, as in ax_find; several of the best kind is ambiguous.
	// With whole, the reply must equal ax_find's: only a one-element reply is cached.
	const exact = n => (q.title === undefined || same(n.title, q.title)) && (q.value === undefined || same(n.value, q.value));
	const best = whole || (q.title === undefined && q.value === undefined) ? ranked : ranked.some(exact) ? ranked.filter(exact) : ranked;
	const ms = performance.now() - t0;
	if (whole && best.length !== 1) return { node: undefined, list: ranked, via: "search", ms, count: best.length };
	if (nth !== undefined) return { node: best[nth], via: "search", ms, count: best.length };
	if (best.length > 1) return { node: undefined, ambiguous: best.slice(0, 5), via: "search", ms, count: best.length };
	if (best.length === 1) {
		const window = watcher ? watcher.identity : await windowRow(ctx, target);
		axCache.set(target, q, best[0], window, watcher?.epoch, { unique: true, wasExact: !!(q.exact || isExactMatch(best[0], q)) });
	}
	return { node: best[0], via: "search", ms, count: best.length };
}

/**
 * Wait for a condition: re-check after each live frame of the window (actual UI
 * change) or, without a watcher, on a short backoff. Resolves { ok, value, ms }.
 */
async function waitUntil(ctx, target, check, timeoutMs) {
	const t0 = performance.now();
	let delay = 10;
	for (;;) {
		if (ctx.cancelled || ctx.over) return { ok: false, cancelled: true, ms: performance.now() - t0 };
		const value = await check();
		if (value) return { ok: true, value, ms: performance.now() - t0 };
		const left = timeoutMs - (performance.now() - t0);
		if (left <= 0) return { ok: false, ms: performance.now() - t0 };
		const watcher = liveHub.get(target);
		if (watcher) await liveHub.waitForChange(target, watcher.seq, Math.min(left, 250));
		else {
			await sleep(Math.min(left, delay));
			delay = Math.min(100, delay * 2);
		}
	}
}

/** Names of controls whose press can be consequential: these need approved: true in a sequence. */
const CONSEQUENTIAL = /\b(send|submit|post|publish|pay|purchase|buy|order|checkout|transfer|delete|remove|erase|destroy|confirm|accept|agree|install|uninstall|sign (?:in|out)|log ?(?:in|out)|share|upload)\b/i;

const QUERY_SCHEMA = obj({
	role: str("Whole role, as in ax_find."), title: str("Label (substring)."), value: str("Value (substring)."),
	exact: bool("Whole title/value only."), within: str("Container ref to search instead of the whole window."),
});
const EXPECT_SCHEMA = obj({
	dialog: bool("This step is expected to open a dialogue of the same process; later steps continue on the original window."),
	value: { type: ["string", "number"], description: "The element's value must equal this." },
	title: str("The element's title must equal this (case-insensitive)."),
	focused: bool("The element must (or must not) hold keyboard focus."),
	find: { ...QUERY_SCHEMA, description: "An element matching this query must appear." },
	gone: { ...QUERY_SCHEMA, description: "No element may match this query." },
});
const POINT_SCHEMA = obj({ x: numb("x"), y: numb("y") }, ["x", "y"]);
const SEGMENT_SCHEMA = obj({
	type: str('"line", "quad", "bezier" or "arc".'), x: numb("End x."), y: numb("End y."),
	c1: POINT_SCHEMA, c2: POINT_SCHEMA, cx: numb("Arc centre x."), cy: numb("Arc centre y."), r: numb("Arc radius."),
	from: numb("Arc start angle (degrees)."), to: numb("Arc end angle (degrees)."), wobble: numb("Arc radius wobble (pixels)."), lobes: numb("Wobble lobes per turn."),
}, ["type"]);

/** Per-write Chromium observation inside a sequence; the end-of-sequence re-check covers later reverts. */
const SEQUENCE_OBSERVE_MS = 250;
/** A sequence's Chromium write must still read the same this long after it, before the next consuming step. */
const SEQUENCE_HOLD_MS = 400;
/** Steps that may legitimately change fields written earlier. */
const CONSUMING = new Set(["press", "click", "keys", "type", "focus"]);

const SEQUENCE_ACTIONS = ["focus", "set_value", "type", "press", "click", "keys", "verify", "wait"];

async function sequenceDelay(ctx, ms) {
	const until = performance.now() + ms;
	for (;;) {
		if (ctx.cancelled || ctx.over) throw new Error("Cancelled: run_sequence stopped during its pause; no next action was sent");
		const left = until - performance.now();
		if (left <= 0) return;
		await sleep(Math.min(left, 10));
	}
}

/** Run one inner tool on the sequence's queue slot, with the parent's cancellation. */
async function innerTool(parent, name, rawArgs) {
	const entry = TOOLS.find(t => t.def.name === name);
	validate(entry.def.inputSchema, rawArgs);
	const args = normalise(name, rawArgs);
	// Writes inside a sequence hold for a shorter window: the sequence re-reads every written field before it reports completion.
	const sub = { unqueued: false, cancelled: false, guardedSequence: true, ensureTakeover:parent.ensureTakeover, observeMs: SEQUENCE_OBSERVE_MS, knownWindow: parent.knownWindow, abort: () => { sub.cancelled = true; } };
	parent.current = sub;
	if (parent.call.cancelled) sub.cancelled = true;
	const release = liveHub.hold(parent.target);
	try {
		const result = await execute(entry, name, args, sub);
		const warnings = sub.context?.verificationWarnings ?? [];
		return { result, warnings, valueWriteAt: sub.context?.valueWriteAt };
	} finally {
		release();
		parent.current = undefined;
	}
}

const stepLabel = (i, step) => `step ${i + 1} (${step.action}${step.find ? ` ${JSON.stringify(step.find)}` : step.ref ? ` ${step.ref}` : ""})`;

class Divergence extends Error {
	constructor(code, message, extra = {}) {
		super(`${code}: ${message}`);
		this.code = code;
		Object.assign(this, extra);
	}
}

async function runSequence(a, ctx) {
	const call = ctx.call;
	const s = await getSession(ctx);
	const target = String(a.target);
	const steps = a.steps;
	if (!Array.isArray(steps) || !steps.length || steps.length > 50) throw new Error("InvalidArguments: steps must be an array of 1 to 50 steps; nothing was sent");
	for (const [i, step] of steps.entries()) {
		if (!SEQUENCE_ACTIONS.includes(step?.action)) throw new Error(`InvalidArguments: ${stepLabel(i, step ?? {})}: action must be one of ${SEQUENCE_ACTIONS.join(", ")}; nothing was sent`);
		if (["focus", "set_value", "press", "verify"].includes(step.action) && !step.find && !step.ref) throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs find or ref; nothing was sent`);
		if (step.action === "set_value" && step.value === undefined) throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs value; nothing was sent`);
		if (step.action === "type" && typeof step.text !== "string") throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs text; nothing was sent`);
		if (step.action === "keys" && step.keys === undefined) throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs keys; nothing was sent`);
		if (step.action === "click" && !step.find && !step.ref && !(Number.isFinite(step.x) && Number.isFinite(step.y))) throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs find, ref or x,y; nothing was sent`);
		if (step.action === "wait" && !step.find && !step.gone && !(step.ms >= 0)) throw new Error(`InvalidArguments: ${stepLabel(i, step)} needs find, gone or ms; nothing was sent`);
	}
	if (steps.some(step => step.action === "set_value")) warmValueWatcher();
	if(a.requireForeground&&steps.some(step=>step.takeover===false))throw new Error("InvalidArguments: requireForeground cannot be combined with background-only steps; nothing was sent");
	const probe = await getProbe(ctx);
	const start = await snapshotWindows(probe);
	const win = start?.find(w => String(w.id) === target);
	if (!win) throw new Error(`WindowNotFound: window ${target} is not in list_windows; nothing was sent`);
	const front0 = start.find(w => w.focused);
	let known = start;
	const parent = { call, target, current: undefined, knownWindow: win };
	const abort = call.abort;
	let leaseActive = false;
	let leaseError;
	let leaseRefusal;
	let leaseSupported = TAKEOVER !== "refuse" && sessionSupports(s, "takeoverLease");
	if (a.requireForeground && (!leaseSupported || !sessionSupports(s,"currentForegroundLease"))) throw new Error("NativeFeatureUnavailable: requireForeground needs current-foreground lease support and permitted input; nothing was sent");
	const releaseLease = async (cancelled = false) => {
		if (!leaseActive) return;
		leaseActive = false;
		try { await s.endTakeoverLease(cancelled); }
		catch (error) { leaseError = error; }
	};
	const ensureLease = async step => {
		if (leaseActive) return true;
		if (!leaseSupported || TAKEOVER === "refuse" || step.takeover === false) return false;
		if (!a.requireForeground && step.takeover === undefined && TAKEOVER !== "prefer" && step.action !== "focus") return false;
		try {
			if(a.requireForeground)await s.beginCurrentForegroundLease(target,{maxLeaseMs:10_000,withCursor:true});
			else await s.beginTakeoverLease(target, { maxLeaseMs: 10_000, withCursor: true });
			leaseActive = true;
			return true;
		} catch (error) {
			const msg = error?.message ?? "";
			if (ACTIVATE_REFUSED.test(msg) || NO_FOREGROUND.test(msg)) {
				leaseSupported = false;
				leaseRefusal = error;
				return;
			}
			throw error;
		}
	};
	parent.ensureTakeover = async () => {
		const held = await ensureLease({ takeover:true });
		if (leaseRefusal) throw leaseRefusal;
		return held;
	};
	call.abort = (why, grace) => { parent.current?.abort?.(why, 0); abort(why, grace); };
	const receipts = [];
	const t0 = performance.now();
	let status = "completed", stop;
	// Chromium writes hold for SEQUENCE_OBSERVE_MS in the watcher. Each must also still
	// read the same at least SEQUENCE_HOLD_MS after the write, checked right before the
	// next step that may legitimately change it (or at the end), so reverts still stop the run.
	let pending = [];
	// After Windows refuses the foreground for an accessibility write (nothing sent), later writes type instead.
	let axWriteRefused = false;
	const checkWrites = async () => {
		for (const w of pending) {
			const left = SEQUENCE_HOLD_MS - (performance.now() - w.at);
			if (left > 0) await sequenceDelay(ctx, left);
			const now = await s.axNode(w.ref).catch(() => undefined);
			if ((now?.value ?? "") !== w.value) {
				const r = receipts[w.step - 1];
				r.status = "diverged";
				r.error = `Postcondition: the field now reads ${JSON.stringify(now?.value ?? null)}, not ${JSON.stringify(w.value)}; the page may have reverted it`;
				throw new Divergence("Postcondition", `step ${w.step}: ${r.error.replace(/^Postcondition: /, "")}`);
			}
			receipts[w.step - 1].held = true;
		}
		pending = [];
	};
	try {
		for (const [i, step] of steps.entries()) {
			const r = { step: i + 1, action: step.action };
			receipts.push(r);
			const ts = performance.now();
			try {
				if (step.action === "wait") await releaseLease(false);
				// Preconditions: no Escape, no cancel, same window and process, no foreign foreground.
				checkInputReady(ctx, s);
				const now = await snapshotWindows(probe);
				const w = now?.find(x => String(x.id) === target);
				if (!w) throw new Divergence("WindowGone", `window ${target} closed before ${stepLabel(i, step)}`);
				if (w.pid !== win.pid) throw new Divergence("WindowReused", `window ${target} now belongs to process ${w.pid}, not ${win.pid}`);
				parent.knownWindow = w;
				const front = now.find(x => x.focused);
				if (leaseActive && front && String(front.id) !== target && front.pid !== win.pid)
					throw new Divergence("UserActivity", `the foreground moved to ${describeWindow(front)} during the sequence; stopping so the user keeps priority`);
				if (front && front0 && String(front.id) !== String(front0.id) && front.pid !== win.pid)
					throw new Divergence("UserActivity", `the foreground moved to ${describeWindow(front)} during the sequence; stopping so the user keeps priority`);
				// A dialogue the app opened changes what later steps would act on.
				const opened = openedSince(known, now, win.pid);
				if (opened.length) {
					if (steps[i - 1]?.expect?.dialog !== true)
						throw new Divergence("DialogOpened", `${describeOpened(opened)} opened during the sequence; act on that window id in a new call`, { dialogs: opened.map(w => pick(w, ["id", "title", "pid"])) });
					known = now;
				}
				// Resolve the element, waiting for it when asked (slow pages).
				let node;
				const query = step.find;
				if (step.ref) node = await s.axNode(step.ref);
				else if (query) {
					const waitMs = Math.min(30_000, step.waitMs ?? 0);
					let last;
					const got = await waitUntil(ctx, target, async () => {
						last = await resolveElement(ctx, s, target, query, { nth: step.nth });
						if (last.ambiguous) return last;
						return last.node && (step.action === "verify" || step.action === "wait" || last.node.enabled !== false) ? last : undefined;
					}, waitMs);
					if (got.cancelled) throw new Error(`Cancelled: run_sequence stopped before ${stepLabel(i, step)}`);
					if (last?.ambiguous)
						throw new Divergence("Ambiguous", `${last.count} elements match ${JSON.stringify(query)}; add exact, role, within or nth`, { candidates: last.ambiguous.map(n => pick(n, ["ref", "role", "title", "value"])) });
					if (!got.ok) {
						if (step.action === "verify" || step.action === "wait") throw new Divergence("Postcondition", `nothing matching ${JSON.stringify(query)} appeared within ${waitMs} ms`);
						throw new Divergence(last?.node ? "Disabled" : "NotFound", `${last?.node ? "the element stayed disabled" : `no element matches ${JSON.stringify(query)}`}${waitMs ? ` within ${waitMs} ms` : ""}`);
					}
					node = got.value.node;
					r.lookup = { via: got.value.via, ms: +got.value.ms.toFixed(1), waitedMs: +got.ms.toFixed(1) };
				}
				if (node) r.element = pick(node, ["ref", "role", "title"]);
				// Approval boundary: a consequential control needs the user's explicit authority.
				if ((step.action === "press" || step.action === "click") && node && CONSEQUENTIAL.test(`${node.title ?? ""}`) && step.approved !== true) {
					await releaseLease(false);
					throw new Divergence("ApprovalRequired", `${JSON.stringify(node.title)} looks consequential; nothing was sent for this step. Ask the user, then rerun the remaining steps with approved: true on this step only if they authorised this exact action`);
				}
				// Earlier writes must still hold before a step that may change them.
				if (CONSUMING.has(step.action)) await checkWrites();
				const wantsTakeover = step.action === "focus" || step.action === "click" || step.action === "type" || step.action === "keys" || (step.action === "set_value" && axWriteRefused) || (a.requireForeground && !["wait","verify"].includes(step.action));
				if (wantsTakeover) {
					await ensureLease(step);
					if (leaseRefusal) throw leaseRefusal;
					if (step.action === "focus" && !leaseActive) throw new Error("NativeFeatureUnavailable: guarded focus requires the bundled takeover-lease addon; nothing was sent for this step");
				}
				// Action.
				const ta = performance.now();
				let sent;
				switch (step.action) {
					case "focus": sent = await innerTool(parent, "element_focus", { ref: node.ref }); break;
					case "press": sent = await innerTool(parent, "element_press", { ref: node.ref }); break;
					case "set_value": {
						const value = valueText(step.value);
						const typed = async why => {
							await ensureLease(step);
							if (leaseRefusal) throw leaseRefusal;
							const current = await s.axNode(node.ref);
							if ((current?.value ?? "") !== "") await innerTool(parent, "element_press_keys", { ref: node.ref, keys: "ctrl+a" });
							r.route = why;
							return innerTool(parent, "element_type", { ref: node.ref, text: value });
						};
						if (axWriteRefused) {
							sent = await typed("typed: Windows refused the foreground for an earlier accessibility write in this sequence");
							break;
						}
						try {
							sent = await innerTool(parent, "element_set_value", { ref: node.ref, value });
						} catch (error) {
							const msg = error?.message ?? String(error);
							// Only a refusal that sent nothing may change route; uncertain writes are never replayed.
							if (!/^BackgroundUnavailable: .*(?:No action was sent|nothing was sent|no input was sent)/s.test(msg)) throw error;
							axWriteRefused = true;
							sent = await typed("typed after the accessibility write was refused before sending");
						}
						break;
					}
					case "type": sent = node
						? await innerTool(parent, "element_type", { ref: node.ref, text: step.text, ...pick(step, ["takeover"]) })
						: await innerTool(parent, "type_text", { target, text: step.text, ...pick(step, ["takeover"]) }); break;
					case "keys": sent = node
						? await innerTool(parent, "element_press_keys", { ref: node.ref, keys: step.keys, ...pick(step, ["takeover"]) })
						: await innerTool(parent, "press_keys", { target, keys: step.keys, ...pick(step, ["takeover"]) }); break;
					case "click": sent = node
						? await innerTool(parent, "element_click", { ref: node.ref, ...pick(step, ["button", "count", "modifiers", "takeover"]) })
						: await innerTool(parent, "click", { target, ...pick(step, ["x", "y", "frame", "button", "count", "modifiers", "takeover"]) }); break;
					case "wait":
						if (!step.find && !step.gone) await sequenceDelay(ctx, Math.min(10_000, step.ms));
						break;
					default: break;
				}
				if (sent) {
					liveHub.noteInput(target);
					r.actMs = +(performance.now() - ta).toFixed(1);
					const lines = sent.result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
					r.reply = lines.split("\n")[0];
					if (sent.warnings.length) r.warnings = sent.warnings;
				}
				// Postconditions.
				const expect = { ...(step.action === "set_value" ? { value: valueText(step.value) } : {}), ...(step.expect ?? {}) };
				if (step.gone) expect.gone = step.gone;
				if (Object.keys(expect).length) {
					const timeout = Math.min(30_000, step.timeoutMs ?? 3000);
					let observed;
					const got = await waitUntil(ctx, target, async () => {
						observed = {};
						if (node && (expect.value !== undefined || expect.title !== undefined || expect.focused !== undefined)) {
							const cur = await s.axNode(node.ref).catch(() => undefined);
							observed.value = cur?.value;
							observed.title = cur?.title;
							observed.focused = cur?.focused;
							if (expect.value !== undefined && (cur?.value ?? "") !== String(expect.value)) return false;
							if (expect.title !== undefined && !same(cur?.title, expect.title)) return false;
							if (expect.focused !== undefined && (cur?.focused === true) !== expect.focused) return false;
						}
						if (expect.find) {
							const hit = await resolveElement(ctx, s, target, expect.find, { nth: 0 });
							observed.found = hit.count;
							if (!hit.node) return false;
						}
						if (expect.gone) {
							const hit = await resolveElement(ctx, s, target, expect.gone, { nth: 0 });
							observed.goneStillPresent = hit.count;
							if (hit.node) return false;
						}
						return true;
					}, timeout);
					r.waitMs = +got.ms.toFixed(1);
					r.observed = observed;
					if (got.cancelled) throw new Error(`Cancelled: run_sequence stopped while checking ${stepLabel(i, step)}`);
					if (!got.ok) throw new Divergence("Postcondition", `${stepLabel(i, step)} did not reach ${JSON.stringify(expect)} within ${timeout} ms; observed ${JSON.stringify(observed)}`);
				}
				if (step.action === "set_value" && node?.ref) pending.push({ ref: node.ref, value: valueText(step.value), at: sent?.valueWriteAt ?? performance.now(), step: i + 1 });
				r.status = "ok";
				r.ms = +(performance.now() - ts).toFixed(1);
			} catch (error) {
				await releaseLease(true);
				r.ms = +(performance.now() - ts).toFixed(1);
				const message = error?.message ?? String(error);
				r.status = error instanceof Divergence ? "diverged" : "failed";
				r.error = message;
				if (error?.candidates) r.candidates = error.candidates;
				if (error?.dialogs) r.dialogs = error.dialogs;
				status = /^UserStopped:/.test(message) ? "user_stopped" : /^Cancelled:/.test(message) ? "cancelled"
					: error?.code === "ApprovalRequired" ? "approval_required" : "stopped";
				stop = error;
				break;
			}
		}
		// Writes no later step consumed must still hold at the end.
		if (!stop) {
			try { await checkWrites(); }
			catch (error) {
				await releaseLease(true);
				stop = error;
				status = "stopped";
			}
		}
	} finally {
		await releaseLease(status !== "completed");
	}
	if (leaseError && !stop) {
		status = "stopped";
		stop = new Divergence("FocusRestore", `input completed but lease cleanup could not be confirmed: ${leaseError.message}; inspect the foreground before continuing`);
	}
	for (let i = receipts.length; i < steps.length; i++) receipts.push({ step: i + 1, action: steps[i].action, status: "not_run" });
	const report = {
		status, target, steps: receipts, ms: +(performance.now() - t0).toFixed(1),
		modelTurns: 1, cache: { ...axCache.stats },
		...(leaseError ? { leaseCleanupError: leaseError.message } : {}),
		...(stop ? { stoppedAt: receipts.find(r => r.status === "diverged" || r.status === "failed")?.step } : {}),
	};
	const lines = [`run_sequence ${status}: ${receipts.filter(r => r.status === "ok").length}/${steps.length} steps ok in ${report.ms} ms`];
	if (stop) lines.push(`${stop.message}\nCompleted steps were not repeated and will not be replayed. Inspect the target before continuing.`);
	if (status === "user_stopped") lines.push("Stop using the computer, tell the user what was done and what remains, and continue only if they ask.");
	const content = [text(lines.join("\n")), json(report)];
	if (!stop) return content;
	const err = new Error(lines.join("\n"));
	err.content = [json(report)];
	err.structured = report;
	throw err;
}

/** Optional inter-step delay (ms) for native takeoverBatch (tunable 0 vs 8 ms). */
const GESTURE_STEP_DELAY_MS = Math.max(0, Math.min(250, Number(process.env.PAOTUI_GESTURE_STEP_DELAY_MS ?? 0) || 0));

/** Gestures: one MCP call, one bounded takeover lease when supported, each native step sent at most once. */
async function runGesture(a, ctx) {
	const s = await getSession(ctx);
	const target = String(a.target);
	if (isScreen(target)) throw new Error("InvalidArguments: gesture needs a window id target so input stays in that window; nothing was sent");
	const kind = a.kind;
	const speed = a.speed;
	const steps = [];
	const batchSteps = [];
	const plan = [];
	if (kind === "path") {
		const [start] = a.start ? await framePoints(s, ctx, a, [a.start]) : [undefined];
		const segs = a.frame === "window" ? await scaleSegments(s, ctx, a, a.segments) : a.segments;
		const path = samplePath(start, segs, { speed });
		plan.push({ drag: path.length, ms: dragMs(path) });
		steps.push(opts => s.drag(target, path, { ...opts, ...pick(a, ["button", "modifiers", "keys"]) }));
		batchSteps.push({ kind: "drag", path, ...pick(a, ["button", "modifiers", "keys"]) });
	} else if (kind === "strokes") {
		if (!Array.isArray(a.strokes) || !a.strokes.length || a.strokes.length > 100) throw new Error("InvalidArguments: strokes must hold 1 to 100 point lists; nothing was sent");
		for (const stroke of a.strokes) {
			const pts = await framePoints(s, ctx, a, stroke);
			const path = sampleStroke(pts, { speed });
			plan.push({ drag: path.length, ms: dragMs(path) });
			steps.push(opts => s.drag(target, path, { ...opts, ...pick(a, ["button", "modifiers", "keys"]) }));
			batchSteps.push({ kind: "drag", path, ...pick(a, ["button", "modifiers", "keys"]) });
		}
	} else if (kind === "place") {
		const raw = placements(a);
		if (raw.length > 200) throw new Error("InvalidArguments: at most 200 placements; nothing was sent");
		const pts = await framePoints(s, ctx, a, raw);
		const texts = Array.isArray(a.text) ? a.text : a.text === undefined ? [] : pts.map(() => a.text);
		const click = pick(a, ["button", "count", "modifiers"]);
		pts.forEach((p, i) => {
			steps.push(opts => s.click(target, p.x, p.y, { ...opts, ...click }));
			batchSteps.push({ kind: "click", x: p.x, y: p.y, ...click });
			const t = texts[i];
			// typeText presses Enter for "\n" itself, so a label and its Enter are one step.
			if (typeof t === "string" && t.length) {
				steps.push(opts => s.typeText(target, t, opts));
				batchSteps.push({ kind: "type_text", text: t });
			}
		});
		plan.push({ placements: pts.length, steps: steps.length });
	} else if (kind === "keys") {
		if (!Array.isArray(a.sequence) || !a.sequence.length || a.sequence.length > 200) throw new Error("InvalidArguments: sequence must hold 1 to 200 items; nothing was sent");
		for (const item of a.sequence) {
			if (item.keys !== undefined) {
				const k = chord(item.keys);
				steps.push(opts => s.keyChord(target, k, opts));
				batchSteps.push({ kind: "key_chord", keys: k });
			} else if (typeof item.text === "string") {
				steps.push(opts => s.typeText(target, item.text, opts));
				batchSteps.push({ kind: "type_text", text: item.text });
			} else if (item.waitMs >= 0 && item.waitMs <= 5000) {
				steps.push(async () => { await sleep(item.waitMs); });
				batchSteps.push({ kind: "wait", waitMs: item.waitMs });
			} else throw new Error("InvalidArguments: each sequence item needs keys, text or waitMs 0..5000; nothing was sent");
		}
		plan.push({ keySteps: steps.length });
	} else throw new Error('InvalidArguments: kind must be "path", "strokes", "place" or "keys"; nothing was sent');
	const t0 = performance.now();
	let tookOver = false;
	const timings = [];
	const fallbackSend = stepped(ctx, steps.map(step => async opts => {
		checkInputReady(ctx, s);
		const t = performance.now();
		const result = await step(opts);
		timings.push(performance.now() - t);
		if (opts.takeover === true) tookOver = true;
		liveHub.noteInput(target);
		return result;
	}));
	const batchSupported = batchSteps.length === steps.length && sessionSupports(s, "takeoverBatch");
	const send = async opts => {
		if (opts.takeover === true && !batchSupported) throw new Error("NativeFeatureUnavailable: guarded foreground gestures require the bundled batch addon; nothing was sent");
		if (opts.takeover === true && batchSupported) {
			if (ctx.inputStepsSent > 0) throw new Error("PartialInput: earlier background steps completed; inspect before sending the remaining steps in a new gesture");
			checkInputReady(ctx, s);
			const plannedMs = batchSteps.reduce((sum, step) => sum + (step.kind === "drag"
				? Math.max(0, step.path.length - 1) * 16
				: step.kind === "wait" ? Math.min(5000, step.waitMs ?? 0) : 200), 0);
			const maxLeaseMs = Math.min(30_000, Math.max(5_000, plannedMs + 1000));
			const res = await s.takeoverBatch(target, batchSteps, { maxLeaseMs, stepDelayMs: GESTURE_STEP_DELAY_MS });
			if (res.completed > 0) {
				ctx.inputStepsSent = (ctx.inputStepsSent ?? 0) + res.completed;
				ctx.inputStepsRemaining = Math.max(0, res.total - res.completed);
				tookOver = true;
				for (const ms of res.stepMs ?? []) timings.push(ms);
				liveHub.noteInput(target);
			}
			if (res.error) {
				const prefix = res.errorCode ? `${res.errorCode}: ` : "";
				throw new Error(res.error.startsWith(prefix) ? res.error : `${prefix}${res.error}`);
			}
			return { focusReturn: res.focusReturn, unconfirmed: res.textUnconfirmed };
		}
		return fallbackSend(opts);
	};
	const reply = await input(ctx, s, "gesture", target, pick(a, ["takeover"]), send);
	const total = performance.now() - t0;
	const sorted = [...timings].sort((x, y) => x - y);
	const summary = {
		kind, steps: steps.length, ms: +total.toFixed(1), plan,
		stepMs: sorted.length ? { p50: +sorted[Math.floor((sorted.length - 1) / 2)].toFixed(1), max: +sorted.at(-1).toFixed(1) } : undefined,
		actionsPerSecond: kind === "place" || kind === "keys" ? +((steps.length * 1000) / total).toFixed(1) : undefined,
		takeover: tookOver,
	};
	return [...reply, json(summary)];
}

/** Path segments given in window pixels, scaled into the screenshot frame like framePoints. */
async function scaleSegments(s, ctx, a, segments) {
	if (!Array.isArray(segments)) return segments;
	const probePoints = [{ x: 1, y: 1 }];
	const [unit] = await framePoints(s, ctx, a, probePoints);
	const sx = unit.x, sy = unit.y;
	const p = q => q && { ...q, x: q.x * sx, y: q.y * sy };
	return segments.map(seg => seg.type === "arc"
		? { ...seg, cx: seg.cx * sx, cy: seg.cy * sy, r: seg.r * Math.min(sx, sy), wobble: (seg.wobble ?? 0) * Math.min(sx, sy) }
		: { ...seg, x: seg.x * sx, y: seg.y * sy, c1: p(seg.c1), c2: p(seg.c2) });
}

async function liveFrameContent(a) {
	const target = String(a.target);
	const fresh = a.fresh !== false;
	const w = fresh ? await liveHub.freshFrame(target, { timeoutMs: Math.min(5000, a.timeoutMs ?? 1000), maxAgeMs: a.maxAgeMs }) : liveHub.get(target);
	if (!w) throw new Error(`LiveNotStarted: live perception is not watching window ${target}; call live_start first`);
	const f = w.frame;
	if (!f) throw new Error(`StaleFrame: window ${target} has no live frame yet`);
	const scale = scaleOf(f);
	const now = performance.now();
	const meta = {
		target, seq: f.seq, epoch: w.epoch, kind: "live", backend: f.backend ?? w.backend,
		capturedAgoMs: Math.round(now - f.capturedAt), confirmedAgoMs: Math.round(now - w.confirmedAt),
		freshSinceInput: w.confirmedInputSeq >= w.inputSeq && w.confirmedAt >= w.lastInputAt,
		inputSeq: w.inputSeq, confirmedInputSeq: w.confirmedInputSeq,
		width: f.width, height: f.height, windowScale: scale, window: f.window,
		changedSincePrevious: f.regions, changedWindowRects: f.regions.map(r => toWindowRect(r, scale)),
		loading: w.loading(), blank: f.blank, covered: f.covered, screenLocked: f.screenLocked,
		invalidations: w.invalidations.filter(x => a.sinceEpoch === undefined || x.epoch > a.sinceEpoch),
		prepared: w.prepared && w.prepared.epoch === w.epoch ? w.prepared : null,
	};
	const notes = ["Live frame (perception only): it never replaces the input coordinate frame. For input use frame: \"window\" with x,y = live pixels × windowScale."];
	if (f.blank) notes.push("blank-uncertain: this window captured as one flat colour (GPU composition). Do not read state from it; take a screenshot, which falls back to display pixels.");
	if (f.covered) notes.push("covered: the window was fully covered; the frame may be stale.");
	if (meta.invalidations.length) notes.push(`The window changed identity or geometry (${meta.invalidations.map(x => x.reasons.join("+")).join(", ")}): earlier refs and live pixels of older epochs are invalid.`);
	const image = a.image ?? "changes";
	const content = [text(notes.join("\n")), json(meta)];
	if (image === "none" || f.blank) return content;
	if (image === "changes" && a.sinceSeq !== undefined) {
		if (a.sinceSeq === f.seq) {
			content.push(text(`no change since seq ${f.seq}`));
			return content;
		}
		if (a.sinceSeq === f.seq - 1 && f.regions.length && !f.full) {
			const rect = unionRect(f.regions);
			content.push(text(`changes crop ${JSON.stringify(rect)} of live seq ${f.seq} (add the crop's x,y; then × windowScale for frame: "window")\n${imageCostLine(rect.width, rect.height)}`));
			content.push({ type: "image", mimeType: "image/png", data: cropPng(f.img, rect).toString("base64") });
			return content;
		}
	}
	content.push(text(`full live frame seq ${f.seq} ${f.width}x${f.height}\n${imageCostLine(f.width, f.height)}`));
	content.push({ type: "image", mimeType: "image/png", data: f.png.toString("base64") });
	return content;
}

const TOOLS = [
	// ----- inspection (read-only) -----
	tool("capabilities", "Computer capabilities", "Backend, permissions, display count, lock state, takeover setting, and running server and tool schema versions.", obj({}), RO, async (a, ctx) => {
		const s = await getProbe(ctx);
		const stops = (peekSession("main") ?? s).escapeStops;
		return [json({ ...s.capabilities, screenState: s.screenState, serverVersion: VERSION, toolSchemaVersion: TOOL_SCHEMA_VERSION, takeoverSetting: TAKEOVER, escapeStops: stops, host: HOST, dataDir: dataDir(), settings: SETTINGS, settingSources: SETTING_SOURCES, settingsFile: SETTINGS_FILE, platform: "win32-x64",
			inputVerification: { blocking: false, capture: "before-after" }, live: liveHub.status(), axCache: axCache.stats, liveStream: liveStream ? { clients: liveStream.info().clients } : null })];
	}),
	tool("list_displays", "List displays", "Monitors with global logical geometry and pixel size.", obj({}), RO, async (a, ctx) => [json(await (await getProbe(ctx)).listDisplays())]),
	tool(
		"list_windows",
		"List windows",
		"Capturable top-level windows: {id, app, title, pid, x, y, width, height, focused}. app prefers exact app names (case-insensitive) and falls back to substrings, as in omp; title is a case-insensitive substring. A failed title filter does not prove a window is absent. wait (0-10000 ms) polls every 100 ms and returns as soon as one window matches, to catch a window that is still opening; with no match by then the list is empty.",
		obj({
			app: str("App name (exact preferred, else substring)."),
			title: str("Title substring."),
			limit: int("Max results (default 100)."),
			wait: int("Milliseconds to keep polling for a match, 0 to 10000 (default 0: list once)."),
		}),
		RO,
		async (a, ctx) => {
			if (a.wait !== undefined && !(Number.isFinite(a.wait) && a.wait >= 0 && a.wait <= MAX_WINDOW_WAIT_MS))
				throw new Error(`InvalidArguments: wait takes milliseconds from 0 to ${MAX_WINDOW_WAIT_MS}; got ${a.wait}; nothing was done`);
			const has = (v, q) => q === undefined || String(v ?? "").toLowerCase().includes(q.toLowerCase());
			const list = async () => {
				let all;
				try {
					all = await (await getProbe(ctx)).listWindows();
				} catch (error) {
					// Win32 addon quirk: an enumeration that finds no window reports failure with error 0.
					if (!/window enumeration query failed.*\(0x00000000\)/.test(error?.message ?? "")) throw error;
					all = [];
				}
				const exact = a.app === undefined ? [] : all.filter(w => String(w.app ?? "").toLowerCase() === a.app.toLowerCase());
				const byApp = exact.length ? exact : all.filter(w => has(w.app, a.app));
				return byApp.filter(w => has(w.title, a.title)).slice(0, a.limit ?? 100);
			};
			const end = Date.now() + (a.wait ?? 0);
			let found = await list();
			while (found.length === 0 && Date.now() < end) {
				await new Promise(r => setTimeout(r, Math.max(1, Math.min(100, end - Date.now()))));
				found = await list();
			}
			return [json(found)];
		},
	),
	tool(
		"list_applications",
		"List applications",
		"Installed/running applications with ids usable by open_application. Pass query (name substring) to find one app: an unfiltered list has hundreds of entries and is cut at limit.",
		obj({ query: str("Name filter (case-insensitive substring)."), runningOnly: bool("Only running apps."), limit: int(`Max results (default ${APP_LIMIT}).`) }),
		RO,
		async (a, ctx) => {
			const all = await (await getProbe(ctx)).listApplications(pick(a, ["query", "runningOnly"]));
			const limit = a.limit ?? APP_LIMIT;
			if (!Array.isArray(all) || all.length <= limit) return [json(all)];
			return [json(all.slice(0, limit)), hint(`showing ${limit} of ${all.length} applications; pass query (a name substring), runningOnly: true or a higher limit to see others`)];
		},
	),
	tool(
		"screenshot",
		"Screenshot",
		"Capture a window or display as PNG with a text caption and estimated image token cost. Full captures have frame ids and identify superseded frames. Use detail: low for cheaper verification. Pointer x,y for input tools are pixels of the latest FULL screenshot of the same target. With region, returns a zoomed detail view. Use changes: true to verify against the last full screenshot of this target. It returns a crop with its position, or no image if unchanged. Zoom and delta crops preserve the full input frame. A missing baseline, changed size or scale, or large change returns a new full screenshot.",
		obj({ target: TARGET, region: obj({ x: numb("x in the full screenshot frame"), y: numb("y"), width: numb("width"), height: numb("height") }, ["x", "y", "width", "height"]), changes: bool("Compare with the previous full frame. Cannot be combined with region."), ...CAPS_PROPS }, ["target"]),
		RO,
		async (a, ctx) => {
			if (a.region && a.changes) throw new Error("InvalidArguments: changes and region cannot be combined");
			const s = await getSession(ctx);
			if (a.region) {
				const options = caps(a);
				const state = inputFrameState(s, a.target);
				state.requestedCaps = options;
				const frame = await s.captureRegion(a.target, a.region, options);
				const title = await captionTitle(ctx, a.target);
				const caption = frameCaption(a.target, title, frame.width, frame.height,
					`zoom ${captionRegion(frame.region ?? a.region)}${captionStatus(frame)}`, { base: state.frame?.id });
				return imageContent(frame, "zoom", undefined, caption);
			}
			if (a.changes) return changesScreenshot(s, ctx, a);
			return fullScreenshot(s, ctx, a.target, caps(a));
		},
	),
	tool(
		"ax_tree",
		"Accessibility tree",
		'OS accessibility tree of a window. Default format is text, one node per line: `- role "label" [ref=eN]: "value"` plus states. With format: "frames", returns up to 12 PNG pages with per-page captions and token estimates, refs first, and non-ASCII shown as \\u{…} escapes. If frames are not cheaper, returns text. Confirm exact refs using ax_find. Refs stay valid across reads until the element\'s role/label changes; a ref missing from the last two reads throws StaleRef (re-read, never guess).',
		obj({ target: TARGET, ...AX_PROPS, format: { ...str("Tree output: text (default) or PNG frames."), enum: ["text", "frames"] } }, ["target"]),
		RO,
		async (a, ctx) => {
			if (a.format !== undefined && a.format !== "text" && a.format !== "frames")
				throw new Error('InvalidArguments: format must be "text" or "frames"');
			const s = await getSession(ctx);
			const snap = await s.axSnapshot(a.target, axOpts(a));
			noteTree(a.target, snap);
			if (a.format !== "frames") return [treeContent(snap)];
			const title = await captionTitle(ctx, a.target);
			return treeFrames(snap, { target: a.target, title });
		},
	),
	tool(
		"observe",
		"Screenshot + accessibility tree",
		"Screenshot and AX tree of one target in one call. The full image includes a caption with its frame id and any superseded frame, plus an estimated token cost. Use detail: low for a smaller screenshot.",
		obj({ target: TARGET, ...CAPS_PROPS, ...AX_PROPS }, ["target"]),
		RO,
		async (a, ctx) => {
			const s = await getSession(ctx);
			return fullScreenshot(s, ctx, a.target, caps(a), { axOptions: axOpts(a) });
		},
	),
	tool(
		"ax_find",
		"Find elements",
		"Query a window's AX tree by role/title/value. Returns element refs, desktop bounds and selected/checked state when available. Roles match whole names or aliases. Title and value match substrings (case-insensitive); exact matches come first, and exact: true returns only those.",
		obj(
			{
				target: TARGET,
				role: str("Whole role, e.g. tab, tabgroup, table, textfield, or a native alias such as TabItem or Edit."),
				title: str("Label (substring)."),
				value: str("Value (substring)."),
				exact: bool("Only elements whose whole title/value equals the given text (case-insensitive, trimmed)."),
				limit: int("Max results."),
				within: str("Ref of a container (from ax_tree/ax_find) to search instead of the whole window. Much faster in big windows: cost grows with the container's size, not the window's."),
				cache: bool("Reuse the ref of an earlier unique match of the same query after checking that it still matches with the same bounds in the same window (default false). On a miss it looks at the old position, then searches the whole window. Queries with several matches are never cached, and input to the window drops its cached refs. A reused reply does not show a second match that appeared elsewhere since; omit cache when that matters."),
			},
			["target"],
		),
		RO,
		async (a, ctx) => {
			const s = await getSession(ctx);
			if (a.cache && !isScreen(a.target) && !(a.limit <= 0)) {
				// Same reply as an uncached ax_find; only a single-element reply is cached and reused.
				const hit = await resolveElement(ctx, s, String(a.target), a, { whole: true, reuse: true });
				const nodes = hit.list ?? (hit.node ? [hit.node] : []);
				if (nodes.some(n => n.role === "textfield")) warmValueWatcher();
				return [json(nodes), hint(`cache: ${hit.via} in ${hit.ms.toFixed(1)} ms`)];
			}
			// Do not auto-scope a default query: validating an old ref cannot
			// exclude a new, higher-ranked match elsewhere in the window.
			const q = findQuery(a);
			const query = () => (a.within === undefined ? s.axQuery(a.target, q) : subtreeQuery(s, a.within, q));
			const t0 = Date.now();
			let found = await query();
			// UIA value queries on live grids (e.g. Excel) can transiently return [] right after a write; retry once.
			// Only spreadsheet grids do this; elsewhere the retry doubles the cost of every value miss (a second full tree walk).
			if (!found.length && a.value !== undefined && (await isGridWindow(ctx, a.target))) {
				await sleep(100);
				found = await query();
			}
			const rankedAll = rankFound({ ...a, limit: undefined }, found);
			const nodes = a.limit === undefined ? rankedAll : rankedAll.slice(0, Math.max(0, a.limit));
			noteRefs(a.target, nodes.map(n => n.ref));
			if (nodes.some(n => n.role === "textfield")) warmValueWatcher();
			const watcher = a.cache !== false && !isScreen(a.target) && a.within === undefined && rankedAll.length === 1
				? liveHub.get(String(a.target)) : undefined;
			if (a.cache !== false && !isScreen(a.target) && a.within === undefined && rankedAll.length === 1) {
				const win = watcher ? watcher.identity : await windowRow(ctx, String(a.target)).catch(() => undefined);
				if (inWindowBounds(win, rankedAll[0])) {
					axCache.set(a.target, lookupQuery(a), rankedAll[0], win, watcher?.epoch, {
						unique: true, wasExact: !!(a.exact || isExactMatch(rankedAll[0], a)),
					});
				}
			}
			const ms = Date.now() - t0;
			const others = nodes.length || isScreen(a.target) ? [] : await siblingWindows(ctx, a.target);
			// The text stays pure JSON (clients parse it); hints are separate, non-text items.
			const hints = [];
			if (others.length) hints.push(`No match in window ${a.target}. Popups, menus and dialogs are separate windows; other windows of this process: ${describeOpened(others)}. Search those ids.`);
			if (a.within === undefined && !isScreen(a.target) && ms > SLOW_FIND_MS)
				hints.push(`This search read the whole window (${ms} ms). Pass within: <ref of a container from ax_tree or ax_find> to search one part of it, often 10x faster.`);
			return [json(nodes), ...hints.map(hint)];
		},
	),
	tool(
		"ax_element",
		"Inspect element",
		"Read one element by ref: role, title, value (full), bounds, actions; optionally its attributes, children and parent.",
		obj({ ref: REF, attributes: bool("Include raw attributes."), children: bool("Include children."), parent: bool("Include parent.") }, ["ref"]),
		RO,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const out = { node: await s.axNode(a.ref) };
			if (a.attributes) out.attributes = await s.axAttributes(a.ref);
			if (a.children) out.children = await s.axChildren(a.ref);
			if (a.parent) out.parent = await s.axParent(a.ref);
			return [json(out)];
		},
	),
	tool(
		"ax_element_at",
		"Element at point",
		"Accessibility hit-test at GLOBAL logical desktop coordinates (as in ax_find bounds / list_windows, not screenshot pixels).",
		obj({ x: numb("Global x."), y: numb("Global y."), target: str('Optional window id scope (default "desktop").') }, ["x", "y"]),
		RO,
		async (a, ctx) => [json(await (await getSession(ctx)).axElementAt(a.target ?? "desktop", a.x, a.y))],
	),
	tool("ax_focused", "Focused element", "The confirmed keyboard focus, or null when unavailable. Does not activate windows.", obj({}), RO, async (a, ctx) => {
		const node = await (await getSession(ctx)).axFocused();
		return [json(node?.focused === true ? node : null)];
	}),
	tool(
		"menu_items",
		"List menu items",
		"Native menu-bar items of a window; with path, that menu's items (depth-first, full paths).",
		obj({ target: TARGET, path: strs('Menu path, e.g. ["File"].') }, ["target"]),
		{ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		async (a, ctx) => [json(await (await getSession(ctx)).menuItems(a.target, a.path))],
	),
	tool(
		"clipboard_read",
		"Read clipboard",
		"Read clipboard text; with image: true, the clipboard image as PNG with a caption and estimated token cost.",
		obj({ image: bool("Read an image instead of text.") }),
		RO,
		async a => {
			const native = await getNative();
			if (a.image) {
				const img = await native.readImageFromClipboard();
				if (!img) return [text("(no image on clipboard)")];
				const size = pngDimensions(img.data);
				if (!size) throw new Error("CaptureFailed: Clipboard image has no readable PNG dimensions");
				let { width, height } = size;
				let data = Buffer.from(img.data);
				const edge = Math.max(width, height);
				if (IMAGE_MAX_EDGE && edge > IMAGE_MAX_EDGE) {
					const decoded = decodePng(data);
					if (!decoded) throw new Error("CaptureFailed: Clipboard PNG could not be resized");
					width = Math.max(1, Math.round(width * IMAGE_MAX_EDGE / edge));
					height = Math.max(1, Math.round(height * IMAGE_MAX_EDGE / edge));
					data = encodePng(cropScale(decoded, { x: 0, y: 0, ...size }, width, height));
				}
				const caption = frameCaption("clipboard", undefined, width, height, "full image");
				return [text(`${caption}\n${imageCostLine(width, height)}`), { type: "image", data: data.toString("base64"), mimeType: img.mimeType }];
			}
			const t = await native.readTextFromClipboard();
			return [text(t ?? "(no text on clipboard)")];
		},
	),

	// ----- input and mutation -----
	tool(
		"click",
		"Click",
		"Click at screenshot pixels in a target window. Takeover brings the window forward and sends real pointer input.",
		obj({ target: TARGET, x: X, y: Y, frame: FRAME, ...POINTER }, ["target", "x", "y"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const o = pick(a, ["button", "count", "modifiers", "takeover"]);
			const [p] = await framePoints(s, ctx, a, [a]);
			return input(ctx, s, "click", a.target, o, opts => s.click(a.target, p.x, p.y, opts), a);
		},
	),
	tool(
		"move_mouse",
		"Move pointer",
		"Move the pointer to screenshot pixels in a target (background moves give no hover).",
		obj({ target: TARGET, x: X, y: Y, frame: FRAME, takeover: TAKEOVER_OPT }, ["target", "x", "y"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const [p] = await framePoints(s, ctx, a, [a]);
			return input(ctx, s, "move_mouse", a.target, pick(a, ["takeover"]), opts => s.moveMouse(a.target, p.x, p.y, opts));
		},
	),
	tool(
		"drag",
		"Drag",
		"Drag along a path of screenshot pixels, optionally holding keys/modifiers. A background drag reaches apps that read posted mouse messages; apps that read the real pointer (Excel's fill handle, many canvases) ignore it, so check the result and rerun once with takeover: true when nothing changed.",
		obj(
			{
				target: TARGET,
				path: { type: "array", minItems: 2, items: obj({ x: numb("x"), y: numb("y") }, ["x", "y"]), description: "Points from start to end." },
				button: POINTER.button,
				modifiers: POINTER.modifiers,
				keys: strs("Keys held for the whole drag, e.g. [\"space\"]."),
				frame: FRAME,
				takeover: TAKEOVER_OPT,
			},
			["target", "path"],
		),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const o = pick(a, ["button", "modifiers", "keys", "takeover"]);
			const path = await framePoints(s, ctx, a, a.path);
			return input(ctx, s, "drag", a.target, o, opts => s.drag(a.target, path, opts));
		},
	),
	tool(
		"scroll",
		"Scroll",
		"Scroll at screenshot pixels. Positive dy scrolls down, positive dx right (wheel detents).",
		obj({ target: TARGET, x: X, y: Y, frame: FRAME, dx: numb("Horizontal amount (default 0)."), dy: numb("Vertical amount (default 0)."), takeover: TAKEOVER_OPT }, ["target", "x", "y"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const [p] = await framePoints(s, ctx, a, [a]);
			return input(ctx, s, "scroll", a.target, pick(a, ["takeover"]), opts => s.scroll(a.target, p.x, p.y, a.dx ?? 0, a.dy ?? 0, opts));
		},
	),
	tool(
		"type_text",
		"Type text",
		'Type text into the target window\'s focused control. "\\n" presses Enter and "\\t" presses Tab (e.g. "Item\\tPrice\\n" fills two cells and moves down). To type into a known field prefer element_type or element_set_value.',
		obj({ target: TARGET, text: str("Text to type."), takeover: TAKEOVER_OPT }, ["target", "text"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			return input(ctx, s, "type_text", a.target, pick(a, ["takeover"]), tabbed(ctx, a.text, (t, opts) => s.typeText(a.target, t, opts), opts => s.keyChord(a.target, ["tab"], opts)));
		},
	),
	tool(
		"press_keys",
		"Press keys",
		"Press a key chord in the target window.",
		obj({ target: TARGET, keys: KEYS, takeover: TAKEOVER_OPT }, ["target", "keys"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			return input(ctx, s, "press_keys", a.target, pick(a, ["takeover"]), opts => s.keyChord(a.target, chord(a.keys), opts));
		},
	),
	tool(
		"hold_keys",
		"Hold keys",
		"Hold keys down for a duration in seconds (0-100), then release them all before the call returns (also on error). For a single chord use press_keys; this is for gestures that need a key held while time passes.",
		obj({ target: TARGET, keys: KEYS, duration: numb("Seconds to hold, 0 to 100."), takeover: TAKEOVER_OPT }, ["target", "keys", "duration"]),
		ACT,
		async (a, ctx) => {
			const duration = a.duration;
			const s = await getSession(ctx);
			return input(ctx, s, "hold_keys", a.target, { duration, ...pick(a, ["takeover"]) }, opts => s.holdKeys(a.target, chord(a.keys), opts));
		},
	),
	tool(
		"hold_mouse",
		"Hold mouse button",
		"Press and hold a mouse button at screenshot pixels for a duration in seconds (0-100), optionally with keys held, then release before the call returns (also on error).",
		obj(
			{
				target: TARGET,
				x: X,
				y: Y,
				duration: numb("Seconds to hold, 0 to 100."),
				button: POINTER.button,
				keys: strs('Keys held during the hold, e.g. ["shift"].'),
				frame: FRAME,
				takeover: TAKEOVER_OPT,
			},
			["target", "x", "y", "duration"],
		),
		ACT,
		async (a, ctx) => {
			const duration = a.duration;
			const s = await getSession(ctx);
			const o = { duration, ...pick(a, ["button", "keys", "takeover"]) };
			const [p] = await framePoints(s, ctx, a, [a]);
			return input(ctx, s, "hold_mouse", a.target, o, opts => s.holdMouse(a.target, p.x, p.y, opts));
		},
	),
	tool(
		"element_press",
		"Press element",
		'Perform an accessibility action on an element: default "press"; see ax_element for other actions. When a control requires the foreground, the server takes over if its setting allows.',
		obj({ ref: REF, action: str(`Windows actions: ${ELEMENT_ACTION_NAMES}. AXInvoke, AXPress and invoke mean press (the default).`) }, ["ref"]),
		ACT,
		async (a, ctx) => {
			const action = a.action ?? "press";
			const key = actionKey(action);
			const refuseRaise = TAKEOVER === "refuse" && key === "raise";
			const s = await getSession(ctx);
			checkEscape(s);
			if (refuseRaise)
				refuse(`element_press(${JSON.stringify(action)})`, "bring the window's application to the front", "Background input reaches covered windows, so no raise is needed.");
			const attributes = await s.axAttributes(a.ref);
			const framework = axAttribute(attributes, "FrameworkId");
			const gecko = framework === "STRING(Gecko)";
			const activate = key === "press";
			let browser;
			if (gecko) {
				const node = await enabledBrowserNode(s, a.ref, attributes, GECKO_DISABLED);
				if (activate) await requireGeckoActivationTarget(s, node, attributes);
				browser = await browserWindow(ctx, s, a.ref, attributes);
			}
			const target = gecko ? browser.target : refTargets.get(a.ref);
			const prepare = browser ? windows => requireGeckoForeground(browser, "press", windows)
				: activate && isChromiumTabClose(attributes) ? prepareTabClose(s, a.ref) : undefined;
			const lines = await watchAction(ctx, s, `${action} sent on ${a.ref}`, target,
				() => s.axPerform(a.ref, key), prepare);
			if (!lines.includes(RECYCLED)) lines.push("Verify with a fresh read.");
			return [text(lines.join("\n"))];
		},
	),
	tool(
		"element_set_value",
		"Set element value",
		"Set an element's value through accessibility (text fields, sliders, pickers) without keystrokes. On Windows, the server takes over for a foreground-only write when permitted. If a classic Win32 edit or combo box ignores the accessibility write, it selects and types the value, then reads it back.",
		obj({ ref: REF, value: { type: ["string", "number"], description: "New value." } }, ["ref", "value"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			ctx.valueWriteSession = s;
			checkValueWriteStop(ctx, s);
			const value = a.value;
			const attributes = await s.axAttributes(a.ref);
			checkValueWriteStop(ctx, s);
			if (isGecko(attributes)) return setBrowserValue(ctx, s, a.ref, value, attributes, "Gecko");
			if (axAttribute(attributes, "FrameworkId") === "STRING(Chrome)") {
				warmValueWatcher();
				return setBrowserValue(ctx, s, a.ref, value, attributes, "Chromium");
			}
			try {
				await writeAxValue(ctx, s, a.ref, value);
				return [text(`value set on ${a.ref}; verify with ax_element`)];
			} catch (error) {
				const why = error?.message ?? String(error);
				if (INPUT_STOP.test(why)) throw error;
				checkValueWriteStop(ctx, s);
				if (!SET_VALUE_RETRY.test(why)) throw error;
				const all = ["ctrl", "a"];
				// Click the field, then send keystrokes to its window: AX insertion is the write that did not stick.
				const win = refTargets.get(a.ref);
				let [sent] = win
					? await input(ctx, s, "element_set_value", win, {}, stepped(ctx, [
							opts => s.axClick(a.ref, opts),
							opts => s.keyChord(win, all, opts),
							opts => s.typeText(win, value, opts),
						]), a)
					: await input(ctx, s, "element_set_value", "element", {}, stepped(ctx, [opts => s.axKeyChord(a.ref, all, opts), opts => s.axType(a.ref, value, opts)]));
				let now = (await s.axNode(a.ref))?.value;
				// Classic Win32 RefEdit/Edit controls (e.g. Excel Data Validation Source) ignore Ctrl+A and append; select with End -> Shift+Home -> Backspace.
				if (!same(now, value) && win) {
					[sent] = await input(ctx, s, "element_set_value", win, {}, stepped(ctx, [
						opts => s.keyChord(win, ["end"], opts),
						opts => s.keyChord(win, ["shift", "home"], opts),
						opts => s.keyChord(win, ["backspace"], opts),
						opts => s.typeText(win, value, opts),
					]));
					now = (await s.axNode(a.ref))?.value;
				}
				if (!same(now, value))
					throw new Error(
						`AxFailed: the accessibility write did not stick (${why}); ${win ? "clicking it, selecting its text and typing" : "selecting its text and typing"} the value then left the field reading ${JSON.stringify(now ?? "")}. Keys were sent: inspect before retrying.`,
					);
				const notes = sent.text.split("\n").slice(1, -1);
				return [text([`value set on ${a.ref} by ${win ? "clicking it, selecting its text and typing" : "selecting its text and typing"}, because the accessibility write did not stick (${why})`, ...notes].join("\n"))];
			}
		},
	),
	tool(
		"element_focus",
		"Focus element",
		"Give an element keyboard focus. This can bring its window forward.",
		obj({ ref: REF }, ["ref"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			checkEscape(s);
			if (TAKEOVER === "refuse") refuse("element_focus", "bring the element's window forward");
			await s.axFocus(a.ref);
			const node = await s.axNode(a.ref).catch(error => {
				const message = error?.message ?? String(error);
				if (!/^(?:AxFailed|AxUnsupported|AxUnconfirmed|Timeout):/.test(message)) throw error;
				ctx.verificationWarnings.push(`Focus verification failed: ${message}`);
				return undefined;
			});
			checkInputReady(ctx, s);
			if (node?.focused !== true)
				ctx.verificationWarnings.push(`FocusUnconfirmed: ${a.ref} does not report keyboard focus; later keys may reach another control.`);
			return [text(node?.focused === true ? `focused ${a.ref}` : `focus requested on ${a.ref}; focus unconfirmed`)];
		},
	),
	tool(
		"element_click",
		"Click element",
		"Click an element by ref (no screenshot needed). Chromium content such as WebView2 needs takeover. Pointer checks choose a matching point when possible; unconfirmed hits warn but do not prevent delivery. Gecko also supports background clicks.",
		obj({ ref: REF, ...POINTER }, ["ref"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const o = pick(a, ["button", "count", "modifiers", "takeover"]);
			checkEscape(s);
			const explicitRefusal = o.takeover === true && TAKEOVER === "refuse";
			const attributes = await s.axAttributes(a.ref);
			const chromium = axAttribute(attributes, "FrameworkId") === "STRING(Chrome)";
			const gecko = isGecko(attributes);
			const geckoNode = gecko ? await enabledBrowserNode(s, a.ref, attributes, GECKO_DISABLED) : undefined;
			if (geckoNode) await requireGeckoActivationTarget(s, geckoNode, attributes);
			if (chromium) {
				const enabled = attributes.find(([name]) => name === "IsEnabled")?.[1];
				if (enabled === "BOOL(false)" || (enabled !== "BOOL(true)" && (await s.axNode(a.ref)).enabled === false))
					throw new Error(DISABLED_CLICK);
			}
			if (explicitRefusal) {
				const manual = "Ask the user to perform the click manually.";
				const recovery = gecko
					? (plainPrimaryClick(o) && ["button", "link", "checkbox", "textfield"].includes(geckoNode.role)
						? "Expose the intended element and retry element_click with takeover: false." : manual)
					: chromium ? manual : "Try element_click without takeover: true.";
				refuse("element_click with takeover: true", "take the user's keyboard and pointer", recovery);
			}
			if (chromium || gecko) {
				const browser = await browserWindow(ctx, s, a.ref, attributes);
				const { target } = browser;
				return input(ctx, s, "element_click", "element", o, opts => {
					// Windows can accept a posted pointer message without delivering it to Chromium.
					if (chromium && opts.takeover !== true) {
						const owner = target ? `window ${target}'s` : "the";
						throw new Error(`${BG}${owner} Chromium element requires system pointer input; no input was sent`);
					}
					return clickBrowserElement(ctx, s, a.ref, attributes, chromium ? "Chromium" : "Gecko", browser, opts);
				});
			}
			try {
				return await input(ctx, s, "element_click", "element", o, opts => s.axClick(a.ref, opts), a);
			} catch (error) {
				const plain = plainPrimaryClick(o) && o.takeover === undefined;
				if (!plain || !/occluded or outside the exact target/.test(error?.message ?? "")) throw error;
				const label = `element_click on ${a.ref}: its centre is covered or outside its window, so the element was pressed through accessibility instead`;
				const lines = await watchAction(ctx, s, label, refTargets.get(a.ref), () => s.axPerform(a.ref, "press"));
				return [text(`${lines.join("\n")}\nVerify with a fresh read.`)];
			}
		},
	),
	tool(
		"element_type",
		"Type into element",
		'Type text into an element: native text fields take it by AX insertion, others as keystrokes once focused. "\\t" is not turned into a Tab key press here; to move to the next field use type_text or press_keys "tab".',
		obj({ ref: REF, text: str("Text to type."), takeover: TAKEOVER_OPT }, ["ref", "text"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			const options = pick(a, ["takeover"]);
			const attributes = await s.axAttributes(a.ref);
			if (isGecko(attributes)) return typeInGecko(ctx, s, a.ref, a.text, attributes, options);
			return input(ctx, s, "element_type", "element", options, opts => s.axType(a.ref, a.text, opts));
		},
	),
	tool(
		"element_press_keys",
		"Press keys in element",
		"Press a key chord in an element once it holds keyboard focus.",
		obj({ ref: REF, keys: KEYS, takeover: TAKEOVER_OPT }, ["ref", "keys"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			return input(ctx, s, "element_press_keys", "element", pick(a, ["takeover"]), opts => s.axKeyChord(a.ref, chord(a.keys), opts));
		},
	),
	tool(
		"menu_select",
		"Select menu command",
		'Select an enabled, unambiguous native menu command, e.g. ["File", "Export…"]. Missing, disabled or ambiguous paths fail. On Windows, the server takes over for a foreground-only command when permitted.',
		obj({ target: TARGET, path: strs("Menu path.") }, ["target", "path"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			checkEscape(s);
			const lines = await watchAction(ctx, s, `selected ${a.path.join(" > ")}`, a.target, () => s.menuSelect(a.target, a.path));
			return [text(lines.join("\n"))];
		},
	),
	tool(
		"raise_window",
		"Raise window",
		"Bring a window to the front and give it the user's keyboard. Use when the window itself needs to be raised; prefer and fallback already take over for foreground-only actions when permitted.",
		obj({ id: str('Window id ("window:<id>" accepted).'), target: str("Alias of id.") }),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			checkEscape(s);
			if (a.id === undefined) throw new Error('InvalidArguments: missing required "id" (or its alias "target"); nothing was sent');
			if (TAKEOVER === "refuse") refuse("raise_window", "bring the window forward and take the user's keyboard");
			const notes = [];
			try {
				await sendActivating(s, () => s.raiseWindow(a.id), undefined, notes, RAISE_REFUSED);
			} catch (error) {
				const msg = error?.message ?? String(error);
				if (RAISE_REFUSED.test(msg)) {
					throw new Error(`${msg} (Windows' foreground lock refused it ${ACTIVATE_RETRY_MS.length + 1} times in a row).${await foregroundUnblock(ctx, a.id)}`);
				}
				throw error;
			}
			return [text([`raised ${a.id}`, ...notes].join("\n"))];
		},
	),
	tool(
		"open_application",
		"Open application",
		"Launch an application by id, path or unique name from list_applications (behind the user's app unless activate).",
		obj({
			id: str("Application id, path or exact name."),
			activate: bool("Bring it to the front (default false)."),
		}, ["id"]),
		ACT,
		async (a, ctx) => {
			const s = await getSession(ctx);
			checkEscape(s);
			if (a.activate && TAKEOVER === "refuse") refuse("open_application with activate", "bring the app forward");
			return [json(await s.openApplication(a.id, pick(a, ["activate"])))];
		},
	),
	tool(
		"clipboard_write",
		"Write clipboard",
		"Replace the clipboard with text.",
		obj({ text: str("Text to copy.") }, ["text"]),
		ACT,
		async a => {
			(await getNative()).copyToClipboard(a.text);
			return [text(`copied ${a.text.length} characters`)];
		},
	),
	tool(
		"reset_session",
		"Reset session",
		"Close the native desktop session: drops screenshot frames and element refs. The next call opens a new one. It runs at once, even while another call is stuck, and cancels that call.",
		obj({}),
		{ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		async () => {
			const closing = Promise.all([dropSession("main"), dropSession("probe"), dropSession("audit")]);
			// Fail the call running on the old session now; calls still queued run on the new one.
			for (const call of calls.values()) if (call.active && !call.unqueued) call.abort("reset_session closed the session");
			const [main] = await closing;
			return [text(main ? `session closed\nwarning: the old native worker was abandoned because ${main}; a call stuck inside it may still take effect. The next call opens a fresh session.` : "session closed")];
		},
	),
	// ----- live perception, guarded sequences and gestures (opt-in) -----
	tool(
		"live_start",
		"Start live perception",
		"Opt in to live perception of one window: a bounded background capture loop (at most 4 windows) that keeps only the newest frame, the regions that changed, and prepared observations (focus, dialogs, loading state, visible controls). It reads only; it never sends input. With stream: true it also opens a private local pipe that pushes frames to a client holding the returned token. Frames stay in memory and are never saved. Stop with live_stop.",
		obj({
			target: str("Window id from list_windows."),
			fps: numb("Fastest capture rate after input or change, 1 to 60 (default 30). It backs off while the window is idle."),
			idleMs: int("Slowest capture interval while idle, 100 to 5000 ms (default 500)."),
			prepare: bool("Prepare likely next observations when the window settles (default true). Read-only."),
			stream: bool("Also push frames over a private, token-protected local named pipe (no network listener). Default false."),
			detail: str('"full" (default) or "low" for a smaller live frame.'),
		}, ["target"]),
		RO,
		async (a, ctx) => {
			if (isScreen(a.target)) throw new Error("InvalidArguments: live perception watches one window id; nothing was started");
			const row = await windowRow(ctx, a.target);
			if (!row) throw new Error(`WindowNotFound: window ${a.target} is not in list_windows; nothing was started`);
			const fps = a.fps === undefined ? 30 : Math.min(60, Math.max(1, a.fps));
			const idle = a.idleMs === undefined ? undefined : Math.min(5000, Math.max(100, a.idleMs));
			const options = { caps: caps(a), fastIntervalMs: Math.round(1000 / fps), idleIntervalMs: idle, prepare: a.prepare !== false };
			liveHub.start(String(a.target), options);
			const out = { started: String(a.target), window: describeWindow(row), fps, idleMs: idle ?? LIVE_LIMITS.idleIntervalMs, limits: LIVE_LIMITS };
			if (a.stream) {
				liveStream ??= await new LiveStream().listen();
				out.stream = { pipe: liveStream.pipe, token: liveStream.token, format: "u32le header length, JSON header, u32le payload length, PNG payload; send the token and a newline first", client: "node scripts/live-client.mjs <pipe> <token>" };
			}
			return [text("Live perception started. Read it with live_frame; it never replaces screenshots as the input coordinate frame."), json(out)];
		},
	),
	tool(
		"live_frame",
		"Live frame",
		'The newest live frame of a watched window: metadata, changed regions, prepared observations and (by default) pixels. fresh: true (default) waits for pixels confirmed after the last input to that window and at most maxAgeMs (default 100) before the call, capturing again when needed, and fails with StaleFrame rather than return older pixels. image: "changes" with sinceSeq returns only the changed crop when exactly one frame passed, else the full frame; "none" returns metadata only.',
		obj({
			target: str("Watched window id."),
			fresh: bool("Require pixels confirmed after the last input to this window (default true)."),
			maxAgeMs: int("With fresh, the oldest pixel confirmation accepted, in ms before the call (default 100; 0 forces a new capture)."),
			timeoutMs: int("How long to wait for a fresh frame, up to 5000 ms (default 1000)."),
			image: str('"changes" (default), "full" or "none".'),
			sinceSeq: int("The seq of the last live frame you saw, for a changes-only image."),
			sinceEpoch: int("Only list invalidations after this epoch."),
		}, ["target"]),
		RO,
		async a => liveFrameContent(a),
	),
	tool(
		"live_stop",
		"Stop live perception",
		"Stop watching one window (or all with no target), free its frames, and close the live pipe when nothing is watched.",
		obj({ target: str("Watched window id; omit to stop all.") }),
		RO,
		async a => {
			const status = liveHub.status();
			const stopped = liveHub.stop(a.target);
			await liveHub.drain();
			if (!liveHub.status().watching.length && liveStream) {
				await liveStream.close();
				liveStream = undefined;
			}
			return [json({ stopped, before: status.watching.map(w => ({ target: w.target, seq: w.seq, epoch: w.epoch, stats: w.stats })) })];
		},
	),
	tool(
		"run_sequence",
		"Run guarded sequence",
		'Run up to 50 local steps on one window in a single call, with a receipt per step. Before each step it checks Escape, cancellation, the window and its process, and that the user did not move to another app. It resolves each element by a fresh search of the window (or a within container), so a duplicate stops the step as Ambiguous; it waits for real UI changes instead of fixed sleeps, checks postconditions and stops at the first divergence. Completed steps are never repeated. Actions: focus, set_value, type, press, click, keys, verify, wait. A press or click on a control named like Send, Submit, Delete, Pay or Confirm stops with ApprovalRequired unless the step has approved: true, which you may set only when the user authorised that exact action.',
		obj({
			target: str("Window id from list_windows."),
			requireForeground: bool("Require the target already be foreground. Never activate another window; refusal sends nothing. Useful when Windows cannot guarantee hand-back."),
			steps: {
				type: "array",
				description: 'Steps in order, e.g. [{"action":"set_value","find":{"role":"textfield","title":"URL","exact":true},"value":"https://example.test"},{"action":"press","find":{"role":"button","title":"Add"}},{"action":"verify","find":{"title":"Queued 1"}}].',
				items: {
					type: "object",
					properties: {
						action: str(SEQUENCE_ACTIONS.join(", ")),
						find: QUERY_SCHEMA,
						nth: int("Pick the nth (0-based) of several matches instead of stopping as ambiguous."),
						ref: str("Element ref instead of find."),
						value: { type: ["string", "number"], description: "set_value: the new value (also checked afterwards)." },
						text: str("type: text to type."),
						keys: KEYS,
						x: numb("click without find: x."), y: numb("click without find: y."),
						frame: FRAME,
						button: POINTER.button, count: POINTER.count, modifiers: POINTER.modifiers,
						takeover: TAKEOVER_OPT,
						waitMs: int("Wait up to this long for the element to appear and be enabled (default 0, max 30000)."),
						expect: EXPECT_SCHEMA,
						gone: { ...QUERY_SCHEMA, description: "wait: an ax_find query that must disappear." },
						ms: int("wait: fixed pause when no find or gone is given (max 10000)."),
						timeoutMs: int("Postcondition timeout (default 3000, max 30000)."),
						approved: bool("Only when the user authorised this exact consequential action."),
					},
					required: ["action"],
				},
			},
		}, ["target", "steps"]),
		ACT,
		async (a, ctx) => runSequence(a, ctx),
	),
	tool(
		"gesture",
		"Gesture",
		'Native gestures in one call, in the window\'s frame or screenshot pixels: "path" (one drag along lines, quad/bezier curves and arcs, sampled for the pointer speed), "strokes" (several drags), "place" (click at points, a ring or a grid, optionally typing a label at each; "\\n" presses Enter) and "keys" (timed key chords, text and pauses). Each step goes out once; takeover steps hand focus back as single calls do. Escape or cancel stops it between steps, and the native layer releases held buttons and keys.',
		obj({
			target: str("Window id from list_windows."),
			kind: str('"path", "strokes", "place" or "keys".'),
			frame: FRAME,
			start: { ...obj({ x: numb("x"), y: numb("y") }, ["x", "y"]), description: "path: start point (optional when the path begins with an arc)." },
			segments: { type: "array", items: SEGMENT_SCHEMA, description: 'path: [{type:"line",x,y} | {type:"quad",c1,x,y} | {type:"bezier",c1,c2,x,y} | {type:"arc",cx,cy,r,from,to,wobble?,lobes?}] (degrees).' },
			strokes: { type: "array", items: { type: "array", items: obj({ x: numb("x"), y: numb("y") }, ["x", "y"]) }, description: "strokes: point lists, one drag each." },
			speed: numb("Pointer speed in pixels per second along a path (default 1800)."),
			points: { type: "array", items: obj({ x: numb("x"), y: numb("y") }, ["x", "y"]), description: "place: explicit points." },
			ring: { ...obj({ cx: numb("Centre x."), cy: numb("Centre y."), r: numb("Radius."), count: int("Points, 1 to 200."), startDeg: numb("Angle of the first point in degrees, 0 = 3 o'clock, -90 = 12 o'clock (default one step clockwise from 12 o'clock).") }, ["cx", "cy", "r", "count"]), description: "place: points on a circle." },
			grid: { ...obj({ x: numb("First x."), y: numb("First y."), cols: int("Columns."), rows: int("Rows."), dx: numb("Column step."), dy: numb("Row step.") }, ["x", "y", "cols", "rows", "dx", "dy"]), description: "place: points on a grid (at most 200)." },
			text: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "place: text typed after each click (one per point, or one for all)." },
			sequence: { type: "array", items: obj({ keys: KEYS, text: str("Text to type."), waitMs: int("Pause, 0 to 5000 ms.") }), description: 'keys: [{keys:"ctrl+s"} | {text:"abc"} | {waitMs:100}].' },
			button: POINTER.button, count: POINTER.count, modifiers: POINTER.modifiers,
			keys: strs("Keys held during path/strokes drags."),
			takeover: TAKEOVER_OPT,
		}, ["target", "kind"]),
		ACT,
		async (a, ctx) => runGesture(a, ctx),
	),
];

// ---------- validation ----------
function typeOk(schema, v) {
	if (schema.anyOf) return schema.anyOf.some(s => typeOk(s, v));
	const types = [].concat(schema.type ?? []);
	if (types.length === 0) return true;
	return types.some(t =>
		t === "string" ? typeof v === "string"
		: t === "number" ? typeof v === "number" && Number.isFinite(v)
		: t === "integer" ? Number.isInteger(v)
		: t === "boolean" ? typeof v === "boolean"
		: t === "array" ? Array.isArray(v) && v.every(i => !schema.items || typeOk(schema.items, i)) && v.length >= (schema.minItems ?? 0)
		: t === "object" ? v !== null && typeof v === "object" && !Array.isArray(v) && validate(schema, v, true)
		: false,
	);
}

function validate(schema, args, quiet = false) {
	const problems = [];
	for (const key of schema.required ?? []) if (args[key] === undefined) problems.push(`missing required "${key}"`);
	for (const [key, value] of Object.entries(args)) {
		const prop = schema.properties?.[key];
		if (!prop) problems.push(`unknown option "${key}" (valid options: ${Object.keys(schema.properties ?? {}).join(", ") || "none"})`);
		else if (value !== undefined && !typeOk(prop, value)) problems.push(`"${key}" has the wrong type`);
	}
	if (quiet) return problems.length === 0;
	if (problems.length) throw new Error(`InvalidArguments: ${problems.join("; ")}; nothing was sent`);
	return true;
}


export const toolDefs = TOOLS.map(t => t.def);
// Identifies the tool catalogue even across builds with the same package version.
const TOOL_SCHEMA_VERSION = createHash("sha256").update(JSON.stringify(toolDefs)).digest("hex").slice(0, 16);

export { useNative };
export const setLogger = setSessionLogger;

const RECYCLED = "The native session was recycled: earlier element refs and screenshot frames are gone, so re-read before acting.";
/** Native replies that mean the session's worker is still busy with the request. */
const WORKER_STUCK = /native desktop operation did not complete|did not reply in time|^Timeout: /;

/** Drop every session the call used; returns the note to add to its error. */
function recycle(ctx) {
	for (const kind of ctx.used) dropSession(kind);
	return ctx.used.has("main") ? ` ${RECYCLED}` : "";
}

/** Accepted spellings: "window:<id>" for a window id, and raise_window's target as an alias of id. */
function normalise(name, args) {
	const out = { ...(args ?? {}) };
	if (name === "raise_window" && out.target !== undefined) {
		if (out.id !== undefined && out.id !== out.target) throw new Error('InvalidArguments: raise_window got both "id" and "target" with different values; nothing was sent');
		out.id = out.target;
		delete out.target;
	}
	for (const key of name === "raise_window" ? ["id"] : ["target"]) {
		const m = typeof out[key] === "string" ? /^\s*window:\s*(\S+)\s*$/i.exec(out[key]) : null;
		if (m) out[key] = m[1];
	}
	if (name === "element_press") {
		const action = out.action ?? "press";
		const key = actionKey(action);
		if (!(TAKEOVER === "refuse" && key === "raise") && !ELEMENT_ACTIONS.includes(key)) {
			const route = key === "raise" ? "; use raise_window to bring a window forward" : "";
			throw new Error(`InvalidArguments: unsupported action ${JSON.stringify(action)}; valid actions: ${ELEMENT_ACTION_NAMES}${route}; nothing was sent`);
		}
	}
	if (name === "element_set_value") out.value = valueText(out.value);
	if (name === "hold_keys" || name === "hold_mouse") out.duration = holdSeconds(out.duration);
	return out;
}

async function execute(entry, name, args, call) {
	// A first-run install has its own timeout; the call deadline starts once the addon is loaded.
	await getNative();
	const extraMs =
		name === "hold_keys" || name === "hold_mouse"
			? Math.ceil(Math.min(100, Math.max(0, Number(args.duration) || 0)) * 1000)
			: name === "list_windows"
				? Math.min(MAX_WINDOW_WAIT_MS, Math.max(0, Number(args.wait) || 0))
				: 0;
	const base = AX_BOUND.has(name) ? AX_MS : CALL_MS;
	const budget = base + extraMs;
	const ctx = { name, budget, deadline: performance.now() + budget, used: new Set(), over: false,
		verificationWarnings: [], get cancelled() { return call.cancelled; } };
	ctx.actionArgs = args;
	ctx.call = call;
	call.context = ctx;
	const after = entry.def.annotations.readOnlyHint
		? "It only reads, so nothing was sent."
		: "Input may have been partly delivered: inspect the target before retrying.";
	if (call.cancelled) throw new Error(`Cancelled: ${name} was cancelled before it started; nothing was sent`);
	let timer;
	let graceTimer;
	call.active = true;
	const stop = new Promise((_, reject) => {
		timer = setTimeout(async () => {
			const checkWriteStop = !!ctx.valueWriteSession;
			const note = checkWriteStop ? "" : recycle(ctx);
			const others =
				peekSession("probe") && AX_BOUND.has(name) && args.target !== undefined && !isScreen(args.target)
					? await siblingWindows(ctx, args.target).catch(() => [])
					: [];
			const siblingNote = others.length
				? ` Other windows of this process are open (a modal may be blocking it): ${describeOpened(others)}. Dismiss or target those first.`
				: "";
			const err = new Error(
				`Timeout: ${name} did not finish within ${budget} ms and was cancelled. ${after}${note}${siblingNote}`,
			);
			err.structured = {
				code: "Timeout",
				tool: name,
				budgetMs: budget,
				recycled: ctx.used.has("main"),
				...(others.length ? { siblingWindows: others } : {}),
			};
			if (checkWriteStop) {
				ctx.over = true;
				err.recycleAfterStopCheck = true;
			}
			reject(err);
		}, budget + Math.min(1000, Math.ceil(base / 10)));
		call.abort = (why, graceMs = 0) => {
			call.cancelled = true;
			call.skipAudit?.();
			for (const kind of ctx.used) peekSession(kind)?.cancel();
			const give = () => {
				const checkWriteStop = !!ctx.valueWriteSession;
				const note = checkWriteStop ? "" : recycle(ctx);
				const error = new Error(`Cancelled: ${name}: ${why}. ${after}${note}`);
				if (checkWriteStop) {
					ctx.over = true;
					error.recycleAfterStopCheck = true;
				}
				reject(error);
			};
			if (graceMs) graceTimer ??= setTimeout(give, graceMs);
			else give();
		};
	});
	try {
		const running = entry.run(args, ctx);
		running.catch(() => {});
		const content = await Promise.race([running, stop]);
		if (ctx.valueWriteSession) {
			clearTimeout(timer);
			if ("refreshEscapeStops" in ctx.valueWriteSession) await ctx.valueWriteSession.refreshEscapeStops();
			checkValueWriteStop(ctx, ctx.valueWriteSession);
		}
		if (ctx.axTakeover) content.push(text(axTakeoverNote(ctx)));
		return { content };
	} catch (error) {
		const message = error?.message ?? String(error);
		const writer = ctx.valueWriteSession;
		if (writer) {
			clearTimeout(timer);
			const recycleWrite = error?.recycleAfterStopCheck ||
				(ctx.browserWriteEngine && !INPUT_STOP.test(message) && WORKER_STUCK.test(message));
			let note = "";
			if (recycleWrite) {
				ctx.over = true;
				writer.cancel();
			}
			if ("refreshEscapeStops" in writer) await writer.refreshEscapeStops();
			if (recycleWrite) note = recycle(ctx);
			if (/^UserStopped:/.test(message)) {
				if (writer.escapeStops > escapeSeen) escapeSeen = writer.escapeStops;
				fenceEscape();
				throw error;
			}
			checkEscape(writer, !!ctx.valueWriteStarted);
			if (INPUT_STOP.test(message)) {
				if (note) error.message += note;
				throw error;
			}
			if (ctx.cancelled) throw valueWriteCancelled(!!ctx.valueWriteStarted, note);
			if (ctx.browserWriteEngine && recycleWrite)
				throw unconfirmedBrowserValue(`the ${ctx.browserWriteEngine} accessibility write did not finish before the worker deadline.`, note);
			if (recycleWrite) {
				if (note) error.message += note;
				throw error;
			}
		}
		if (INPUT_STOP.test(message)) throw error;
		const guarded = await axForegroundRefusal(ctx, message);
		if (guarded) throw guarded;
		if (WORKER_STUCK.test(message) && !message.includes(RECYCLED) && !/^Timeout: \w+ did not finish/.test(message))
			throw new Error(message + recycle(ctx));
		if (/^WindowNotFound:/.test(message) && !call.cancelled) {
			// A window id that matched nothing: name the open windows so the next call needs no list_windows.
			// The call is over: its deadline must not recycle the session while the list is read.
			clearTimeout(timer);
			const probe = await getProbe(ctx).catch(() => undefined);
			const list = probe && (await snapshotWindows(probe));
			if (list) {
				const locked = LOCKED_TEXT.test(message) || probe.screenState?.screenLocked === true;
				const miss = new Error(`${message}\n${describeWindowMiss(list, { locked })}`);
				if (error.structured) miss.structured = error.structured;
				throw miss;
			}
		}
		throw error;
	} finally {
		ctx.over = true;
		ctx.stopValueWatch?.();
		clearTimeout(timer);
		clearTimeout(graceTimer);
		call.active = false;
		// Late cancels (during the after-input audit) end the capture rather than wait for it.
		call.abort = () => {
			call.cancelled = true;
			call.skipAudit?.();
		};
	}
}

async function executeWithAudit(entry, name, rawArgs, call) {
	if (call.cancelled) throw new Error(`Cancelled: ${name} was cancelled before it started; nothing was sent`);
	validate(entry.def.inputSchema, rawArgs ?? {});
	const args = normalise(name, rawArgs);
	if (!inputActions.has(name)) return execute(entry, name, args, call);
	if (call.seq <= escapeFence)
		throw new Error(`UserStopped: the user pressed Escape while ${name} was waiting in the queue; nothing was sent. Stop using the computer, tell the user what you did and what remains, and continue only if they ask.`);
	await getNative();
	const target = name === "open_application" ? "desktop" : args.target ?? args.id ?? refTargets.get(args.ref);
	const audit = new InputAudit(() => openSession("audit", 750), () => dropSession("audit", 0));
	call.skipAudit = () => audit.skip();
	if (call.cancelled) audit.skip();
	await audit.capture("before", target);
	let result, failure;
	const liveTarget = target === "desktop" || target === undefined ? undefined : String(target);
	// A sequence pauses capture only around its own input steps: its waits need live frames.
	const release = name === "run_sequence" ? () => {} : liveHub.hold(liveTarget);
	// A cancel resumes capture at once, so live frames show when the input stopped.
	call.releaseLive = release;
	try { result = await execute(entry, name, args, call); }
	catch (error) { failure = error; }
	finally { release(); }
	if (/^UserStopped:/.test(failure?.message ?? "")) {
		// This reply already tells the agent to stop: acknowledge the Escape and refuse what queued behind it.
		const stops = call.context?.mainSession?.escapeStops;
		if (Number.isFinite(stops) && stops > (escapeSeen ?? 0)) escapeSeen = stops;
		fenceEscape();
	}
	// Live frames confirmed before this point no longer count as fresh for the target.
	liveHub.noteInput(liveTarget);
	// Input can add, remove or rename controls: refs cached for the window are no longer trusted.
	if (liveTarget) axCache.invalidate(liveTarget);
	else axCache.clear();
	const warnings = call.context?.verificationWarnings ?? [];
	warnings.push(...(call.context?.mainSession?.verificationWarnings ?? []));
	const report = failure ? { content: [], structuredContent: failure.structured } : result;
	report.structuredContent = { ...report.structuredContent, verificationWarnings: warnings };
	if (warnings.length) report.content.push(text(warnings.map(warning => `Verification warning: ${warning}`).join("\n")));
	if (call.cancelled || /^(?:UserStopped|Cancelled):/.test(failure?.message ?? "")) audit.skip();
	else await audit.capture("after", target);
	audit.attach(report);
	if (!failure) return report;
	failure.content = report.content;
	failure.structured = report.structuredContent;
	throw failure;
}

export function callTool(name, args, { requestId }) {
	const entry = TOOLS.find(t => t.def.name === name);
	const unqueued = UNQUEUED.has(name);
	const key = requestId ?? Symbol(name);
	const call = {
		seq: ++callSeq,
		unqueued,
		cancelled: false,
		// Early cancels (queued, or during the before-input audit) end the capture rather than wait for it.
		abort: () => {
			call.cancelled = true;
			call.skipAudit?.();
		},
	};
	calls.set(key, call);
	const run = () => {
		call.active = true;
		return executeWithAudit(entry, name, args, call).catch(error => {
			const ctx = call.context;
			if (!ctx?.inputStepsSent && !ctx?.axTakeover) throw error;
			const failure = error instanceof Error ? error : new Error(String(error));
			if (ctx.inputStepsSent) {
				const progress = ctx.inputStepsRemaining ? "Partial delivery" : "Input already sent";
				failure.message = failure.message.replace(/\b(?:nothing|no (?:input|action)) was sent\b/gi, "the failed step sent nothing") +
					`\n${progress}: ${ctx.inputStepsSent} input step(s) completed. Inspect the target before retrying; do not repeat completed steps.`;
			}
			if (ctx.axTakeover) failure.message += `\n${axTakeoverNote(ctx)}`;
			throw failure;
		});
	};
	// One call at a time on the main session: screenshot frames and refs are per-session state.
	const result = unqueued ? run() : queue.then(run, run);
	if (!unqueued) queue = result.catch(() => {});
	const done = () => {
		call.active = false;
		if (calls.get(key) === call) calls.delete(key);
	};
	result.then(done, done);
	return result;
}

/** Cancel queued native work and close the sessions, bounded so shutdown never hangs. */
export async function shutdown(ms = 2000) {
	liveHub.stop();
	stopValueWatcher();
	await Promise.all([liveStream?.close(), dropSession("main", ms), dropSession("probe", ms), dropSession("audit", ms), dropSession("live", ms), dropSession("prepare", ms)]);
}

export function cancelRequest(requestId) {
	const call = calls.get(requestId);
	call?.releaseLive?.();
	call?.abort("the client cancelled the request", CANCEL_GRACE_MS);
}
