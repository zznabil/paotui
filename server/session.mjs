// Native desktop sessions and their recovery.
//
// Each DesktopSession runs every request on one native worker thread. A UI
// Automation call that never returns blocks that thread for good and can hold
// the addon's process-wide input lock: cancel() cannot interrupt it and close()
// times out. So the "main" native session runs in a child process that can be
// killed when abandoned, releasing every native lock. Stateless reads (window,
// display and application listings) use an in-process "probe" session so they
// never wait behind a UIA or input call.

import { fork } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadNative } from "./native.mjs";
import { SETTINGS } from "./config.mjs";

/** Sessions in one process with this key share their physical-Escape count. */
const ESCAPE_KEY = `paotui-${process.pid}`;
const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-worker.mjs");
const TAKEOVER_REQUIRED = "Unsupported desktop addon: paotui requires Windows takeover support. Reinstall paotui with its pinned desktop addon.";

let native;
let mocked = false;
const live = { main: undefined, probe: undefined, audit: undefined, live: undefined, prepare: undefined };
const listeners = [];
let log = () => {};

export function setSessionLogger(fn) {
	log = fn;
}

/** Test hook: use a stand-in for the native addon. */
export function useNative(addon) {
	native = addon;
	mocked = true;
}

export async function getNative() {
	native ??= (await loadNative(log)).native;
	return native;
}

export function createWorkerSession() {
	// "advanced" serialization (V8 structured clone) preserves Uint8Array/Buffer frames from capture/observe.
	const child = fork(WORKER_PATH, [ESCAPE_KEY], {
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		serialization: "advanced",
	});
	let nextId = 1;
	const pending = new Map();
	const state = { escapeStops: 0, capabilities: {}, screenState: undefined, features: {}, exited: false, warnings: [] };

	const failAll = why => {
		for (const { reject } of pending.values()) reject(new Error(why));
		pending.clear();
	};

	const ready = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			state.exited = true;
			const why = `native desktop worker exited (code=${code}, signal=${signal})`;
			reject(new Error(why));
			failAll(why);
		});
		child.on("message", msg => {
			if (!msg || typeof msg !== "object") return;
			if (msg.meta) Object.assign(state, msg.meta);
			if (msg.warnings?.length) state.warnings.push(...msg.warnings);
			if (msg.type === "log") log(msg.message);
			else if (msg.type === "ready") {
				if (state.capabilities?.takeover === true) resolve();
				else {
					reject(new Error(TAKEOVER_REQUIRED));
					child.kill();
				}
			} else if (msg.type === "reply") {
				const entry = pending.get(msg.id);
				if (!entry) return;
				pending.delete(msg.id);
				if (msg.ok) entry.resolve(msg.result);
				// Worker errors carry only `message`; error codes (e.g. InputFailed:) live in the text prefix.
				else entry.reject(new Error(msg.message));
			}
		});
	});

	const call = (method, ...args) =>
		ready.then(
			() =>
				new Promise((resolve, reject) => {
					if (state.exited || !child.connected) return reject(new Error("native desktop worker is closed"));
					const id = nextId++;
					pending.set(id, { resolve, reject });
					child.send({ id, method, args });
				}),
		);

	const target = {
		// Resolves once the worker sent its capabilities; refuse rules read them synchronously.
		ready,
		get exited() {
			return state.exited;
		},
		get escapeStops() {
			return state.escapeStops;
		},
		async refreshEscapeStops() {
			if (state.exited || !child.connected) return;
			let timer;
			try {
				await Promise.race([call("readEscapeStops"), new Promise(resolve => {
					timer = setTimeout(resolve, 150);
				})]);
			} catch {} finally { clearTimeout(timer); }
		},
		get capabilities() {
			return state.capabilities;
		},
		get screenState() {
			return state.screenState;
		},
		get features() {
			return state.features;
		},
		get verificationWarnings() {
			return state.warnings.splice(0);
		},
		setRunDeadline(ms) {
			if (!state.exited && child.connected) {
				ready.then(() => {
					if (!state.exited && child.connected) child.send({ id: 0, method: "setRunDeadline", args: [ms] });
				}).catch(() => {});
			}
		},
		cancel() {
			if (!state.exited && child.connected) {
				try {
					child.send({ id: 0, method: "cancel", args: [] });
				} catch {}
			}
		},
		close() {
			return call("close").catch(() => {});
		},
		kill() {
			if (!state.exited) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		},
	};

	return new Proxy(target, {
		get(obj, prop) {
			if (prop === "then" || prop in obj || typeof prop === "symbol") return obj[prop];
			return (...args) => call(prop, ...args);
		},
	});
}

/** The "main" session holds screenshot frames and element refs; "probe" serves stateless reads. */
export async function getSession(kind, runMs) {
	await getNative();
	if ((kind === "audit" || kind === "live" || kind === "prepare") && live[kind]?.exited === true) live[kind] = undefined;
	if (!live[kind]) {
		if (kind !== "probe" && !mocked) live[kind] = createWorkerSession();
		else {
			const s = new native.DesktopSession({ escapeStopKey: ESCAPE_KEY, advisoryVerification: kind !== "audit" && SETTINGS.takeover !== "refuse" });
			if (s.capabilities?.takeover !== true) {
				await s.close();
				throw new Error(TAKEOVER_REQUIRED);
			}
			live[kind] = s;
		}
	}
	const s = live[kind];
	if (s.ready) {
		try {
			await s.ready;
		} catch (error) {
			if (live[kind] === s) live[kind] = undefined;
			throw error;
		}
	}
	s.setRunDeadline(runMs);
	return s;
}


/** Feature check handling worker Proxy sessions, raw native sessions, and unit-test mocks. */
export function sessionSupports(session, feature) {
	if (!session) return false;
	if (session.features && typeof session.features === "object") {
		return session.features[feature] === true;
	}
	if (feature === "takeoverBatch") return typeof session.takeoverBatch === "function";
	if (feature === "takeoverLease") return typeof session.beginTakeoverLease === "function" && typeof session.endTakeoverLease === "function";
	if (feature === "currentForegroundLease") return typeof session.beginCurrentForegroundLease === "function" && typeof session.endTakeoverLease === "function";
	if (feature === "wgc") return typeof session.wgcStart === "function" && typeof session.wgcWaitFrame === "function" && typeof session.wgcStop === "function";
	return false;
}

/** The open session of a kind, if any, without creating one. */
export const peekSession = kind => live[kind];

/** Called when the main session is dropped, to forget state tied to it. */
export function onMainDropped(fn) {
	listeners.push(fn);
}

/**
 * Drop a session now and close it without waiting for a stuck worker.
 * Kills a stuck child-process worker so process-wide native locks are freed.
 * Resolves to undefined once closed, or to why it did not close within ms.
 */
export function dropSession(kind, ms = 2500) {
	const session = live[kind];
	if (!session) return Promise.resolve(undefined);
	live[kind] = undefined;
	if (kind === "main") for (const fn of listeners) fn();
	let timer;
	const closed = (async () => {
		session.cancel();
		await session.close();
	})().then(
		() => undefined,
		error => error?.message ?? String(error),
	);
	const killMs = typeof session.kill === "function" ? Math.min(ms, 300) : ms;
	const late = new Promise(resolve => {
		timer = setTimeout(() => {
			if (typeof session.kill === "function") session.kill();
			resolve(`it did not close within ${killMs} ms`);
		}, killMs);
		timer.unref();
	});
	return Promise.race([closed, late]).then(why => {
		clearTimeout(timer);
		if (why) log(`abandoned ${kind} desktop session: ${why}`);
		return why;
	});
}
