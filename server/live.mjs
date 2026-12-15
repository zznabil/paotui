// Opt-in live perception: a bounded, per-window capture loop that keeps the
// newest frame, the tiles that changed and when the pixels were last confirmed.
//
// - Opt-in only (live_start). At most MAX_TARGETS windows, one capture in flight
//   per loop, one frame kept per window: a newer frame supersedes the older one.
// - Adaptive: fast after input or change, backing off while the window is idle.
// - Fresh: a frame confirmed before the last input to its window is never
//   returned as fresh. A caller waits for a newer confirmation or gets an error.
// - Invalidation: a move, resize, DPI change, title change (navigation), new
//   process behind the same id, or a closed window starts a new epoch and drops
//   cached accessibility references of that window.
// - Speculation: once the window settles, read focus, dialogs, loading state and
//   visible controls. Read-only; never input. Bounded in time and frequency.
// - Frames live in memory only and are never written to disk. Live frames are
//   perception frames: they never replace the input coordinate frame or the
//   before/after audit images of input calls.

import { EventEmitter } from "node:events";
import { decodePng, encodePng, isUniform } from "./blank.mjs";
import { sessionSupports } from "./session.mjs";

export const LIMITS = Object.freeze({
	maxTargets: 4,
	minIntervalMs: 16,
	fastIntervalMs: 33,
	idleIntervalMs: 500,
	fastWindowMs: 1500,
	tile: 32,
	maxRegions: 8,
	prepareMs: 400,
	prepareEveryMs: 500,
	prepareQuietMs: 250,
	maxControls: 16,
	maxAgeMs: 100,
});

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Bounding rects of changed tiles, merged into at most `max` rects. Pixel units of the frame. */
export function changedRegions(before, after, tile = LIMITS.tile, max = LIMITS.maxRegions) {
	const { width, height } = after;
	if (!before || before.width !== width || before.height !== height) return { full: true, regions: [{ x: 0, y: 0, width, height }], tiles: Infinity };
	const cols = Math.ceil(width / tile), rows = Math.ceil(height / tile);
	const dirty = new Uint8Array(cols * rows);
	const stride = width * 4;
	let count = 0;
	for (let y = 0; y < height; y++) {
		const start = y * stride;
		const a = before.rgba.subarray(start, start + stride), b = after.rgba.subarray(start, start + stride);
		if (a.equals(b)) continue;
		const row = Math.floor(y / tile);
		for (let c = 0; c < cols; c++) {
			const i = row * cols + c;
			if (dirty[i]) continue;
			const s = c * tile * 4, e = Math.min(stride, s + tile * 4);
			if (!a.subarray(s, e).equals(b.subarray(s, e))) {
				dirty[i] = 1;
				count++;
			}
		}
	}
	if (!count) return { full: false, regions: [], tiles: 0 };
	// Connected tiles become one rect each.
	const seen = new Uint8Array(dirty.length);
	let rects = [];
	for (let i = 0; i < dirty.length; i++) {
		if (!dirty[i] || seen[i]) continue;
		let x0 = cols, y0 = rows, x1 = 0, y1 = 0;
		const stack = [i];
		seen[i] = 1;
		while (stack.length) {
			const j = stack.pop();
			const cx = j % cols, cy = (j - cx) / cols;
			x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
			for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
				const nx = cx + dx, ny = cy + dy;
				if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
				const k = ny * cols + nx;
				if (dirty[k] && !seen[k]) { seen[k] = 1; stack.push(k); }
			}
		}
		rects.push({ x: x0 * tile, y: y0 * tile, width: Math.min(width, (x1 + 1) * tile) - x0 * tile, height: Math.min(height, (y1 + 1) * tile) - y0 * tile });
	}
	// Too many rects: merge the two whose union grows least, until within max.
	const union = (a, b) => {
		const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
		return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
	};
	const area = r => r.width * r.height;
	while (rects.length > max) {
		let best;
		for (let i = 0; i < rects.length; i++)
			for (let j = i + 1; j < rects.length; j++) {
				const u = union(rects[i], rects[j]);
				const cost = area(u) - area(rects[i]) - area(rects[j]);
				if (!best || cost < best.cost) best = { i, j, u, cost };
			}
		rects = rects.filter((_, k) => k !== best.i && k !== best.j);
		rects.push(best.u);
	}
	const full = count === dirty.length;
	return { full, regions: rects, tiles: count };
}

/** RGBA crop of a decoded frame, encoded as PNG. */
export function cropPng(img, rect) {
	const rowBytes = rect.width * 4;
	const rgba = Buffer.alloc(rowBytes * rect.height);
	for (let y = 0; y < rect.height; y++) {
		const start = ((rect.y + y) * img.width + rect.x) * 4;
		img.rgba.copy(rgba, y * rowBytes, start, start + rowBytes);
	}
	return encodePng({ width: rect.width, height: rect.height, rgba });
}

const identityOf = w => w && { id: String(w.id), pid: w.pid, title: w.title ?? "", x: w.x, y: w.y, width: w.width, height: w.height };

/** Why a window's identity changed, or [] when it is the same window in the same place. */
export function identityChanges(before, after) {
	if (!before) return [];
	if (!after) return ["closed"];
	const out = [];
	if (before.pid !== after.pid) out.push("process");
	if (before.title !== after.title) out.push("title");
	if (before.x !== after.x || before.y !== after.y) out.push("moved");
	if (before.width !== after.width || before.height !== after.height) out.push("resized");
	return out;
}

class Watcher {
	constructor(hub, target, options) {
		this.hub = hub;
		this.target = target;
		this.options = options;
		this.seq = 0;
		this.epoch = 1;
		this.invalidations = [];
		this.frame = undefined; // { seq, epoch, capturedAt, startedAt, png, img, width, height, regions, blank, covered, backend }
		this.confirmedAt = 0; // last time the pixels were read and found equal to this.frame
		this.lastInputAt = 0;
		this.lastInputEpochMs = 0;
		this.inputSeq = 0;
		this.confirmedInputSeq = 0;
		this.lastChangeAt = 0;
		this.interval = LIMITS.fastIntervalMs;
		this.recent = []; // changed flags of the last ticks, for loading/animation status
		this.stats = { ticks: 0, changes: 0, captureMs: 0, decodeMs: 0, superseded: 0, errors: 0, lastError: undefined, prepares: 0, prepareMs: 0 };
		this.prepared = undefined;
		this.prepareAt = 0;
		this.holds = 0;
		this.forceCaptureRequested = false;
		this.backend = this.options.backend === "poll" ? "poll" : "auto";
		this.wgcActive = false;
		this.wgcSeq = 0;
		this.running = true;
		this.kick = undefined;
		this.done = this.loop();
	}

	wake() {
		this.interval = LIMITS.fastIntervalMs;
		const k = this.kick;
		this.kick = undefined;
		k?.();
	}

	hold() {
		this.holds = (this.holds ?? 0) + 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holds--;
			if (this.holds <= 0) {
				this.holds = 0;
				const u = this.unhold;
				this.unhold = undefined;
				u?.();
			}
		};
	}

	noteInput(at = performance.now()) {
		this.inputSeq++;
		this.lastInputAt = Math.max(this.lastInputAt, at);
		this.lastInputEpochMs = Math.max(this.lastInputEpochMs, Date.now());
		this.wake();
	}

	async loop() {
		while (this.running) {
			const t0 = performance.now();
			try {
				await this.tick();
			} catch (error) {
				this.stats.errors++;
				this.stats.lastError = error?.message ?? String(error);
				if (/WindowNotFound|was not found|disappeared/.test(this.stats.lastError)) {
					this.invalidate(["closed"]);
					this.running = false;
					break;
				}
				// A failing capture backs off fully instead of spinning.
				this.interval = LIMITS.idleIntervalMs;
			}
			if (!this.running) break;
			if (this.wgcActive && !this.stats.lastError) {
				this.interval = LIMITS.fastIntervalMs;
				continue;
			}
			const fast = performance.now() - Math.max(this.lastInputAt, this.lastChangeAt) < LIMITS.fastWindowMs;
			this.interval = fast ? Math.max(LIMITS.minIntervalMs, this.options.fastIntervalMs ?? LIMITS.fastIntervalMs)
				: Math.min(this.options.idleIntervalMs ?? LIMITS.idleIntervalMs, Math.max(LIMITS.fastIntervalMs, this.interval * 2));
			const wait = this.forceCaptureRequested ? 0 : Math.max(0, this.interval - (performance.now() - t0));
			if (wait > 0) await new Promise(resolve => {
				const timer = setTimeout(resolve, wait);
				this.kick = () => { clearTimeout(timer); resolve(); };
			});
			this.kick = undefined;
		}
		if (this.wgcActive) {
			this.wgcActive = false;
			Promise.resolve(this.captureSession?.wgcStop?.(this.target)).catch(() => {});
		}
		this.hub.emit("stopped", this.target);
	}

	invalidate(reasons) {
		this.epoch++;
		this.invalidations.push({ epoch: this.epoch, at: Date.now(), reasons });
		if (this.invalidations.length > 8) this.invalidations.shift();
		this.prepared = undefined;
		this.hub.emit("invalidate", this.target, reasons);
	}

	recordFrame(capture, { startedPerf, startedAtMs, decodeMs = 0, captureMs = 0, inputSeqAtStart, allowConfirmInput, identity, backend, wgcRegions, wgcFull, wgcBlank }) {
		const hub = this.hub;
		this.stats.ticks++;
		this.stats.captureMs += captureMs;
		this.stats.decodeMs += decodeMs;
		const geometry = `${capture.width}x${capture.height}/${capture.coordinateWidth}x${capture.coordinateHeight}`;
		if (this.frame && this.geometry !== geometry) this.invalidate(["scale"]);
		this.geometry = geometry;
		const previous = this.frame;
		const flags = () => {
			if (!previous) return;
			previous.covered = !!capture.covered;
			previous.screenLocked = !!capture.screenLocked;
		};
		const confirmCausal = () => {
			this.confirmedAt = Math.max(this.confirmedAt, startedPerf);
			if (allowConfirmInput && this.holds === 0 && this.inputSeq === inputSeqAtStart) {
				this.confirmedInputSeq = Math.max(this.confirmedInputSeq, inputSeqAtStart);
			}
		};
		const png = capture.data ? Buffer.from(capture.data.buffer, capture.data.byteOffset, capture.data.byteLength) : undefined;
		if (!png) {
			flags();
			confirmCausal();
			this.recent.push(false);
		} else if (previous && !wgcRegions && previous.png.equals(png)) {
			flags();
			confirmCausal();
			this.recent.push(false);
		} else {
			const tDec = performance.now();
			const img = decodePng(png);
			this.stats.decodeMs += performance.now() - tDec;
			if (!img) throw new Error("CaptureFailed: live frame could not be decoded");
			const delta = (!previous && wgcRegions?.length)
				? { full: !!wgcFull, regions: wgcRegions }
				: changedRegions(previous?.img, img);
			if (previous && !delta.regions.length && !(wgcRegions?.length && capture.changed)) {
				flags();
				confirmCausal();
				this.recent.push(false);
			} else {
				const regions = delta.regions.length ? delta.regions : wgcRegions;
				const full = delta.regions.length ? delta.full : !!wgcFull;
				if (previous) this.stats.superseded++;
				this.seq++;
				this.stats.changes++;
				this.lastChangeAt = Math.max(this.lastChangeAt, startedPerf);
				this.frame = {
					seq: this.seq, epoch: this.epoch, capturedAt: startedPerf, startedAt: startedAtMs, at: Date.now(), png, img,
					width: img.width, height: img.height, regions, full,
					blank: wgcBlank !== undefined ? !!wgcBlank : isUniform(img),
					covered: !!capture.covered, screenLocked: !!capture.screenLocked,
					window: identity, coordinateWidth: capture.coordinateWidth, coordinateHeight: capture.coordinateHeight,
					backend,
				};
				confirmCausal();
				this.recent.push(true);
				hub.emit("frame", this.target, this.frame);
			}
		}
		if (this.recent.length > 6) this.recent.shift();
		hub.emit("tick", this.target, this.seq);
	}

	async tick() {
		const hub = this.hub;
		// No capture while input to this window is in flight: capturing makes the
		// app's UI thread paint for us and slows the input it is handling.
		while (this.holds > 0 && this.running) await new Promise(resolve => { this.unhold = resolve; });
		if (!this.running) return;
		const windows = await hub.listWindows();
		if (!this.running) return;
		const win = windows?.find(w => String(w.id) === this.target);
		const identity = identityOf(win);
		const changes = windows ? identityChanges(this.identity, identity) : [];
		if (!win && windows) {
			this.identity = undefined;
			throw new Error(`WindowNotFound: window ${this.target} closed`);
		}
		const prevPid = this.identity?.pid;
		if (changes.length) this.invalidate(changes);
		if (identity) this.identity = identity;
		const session = await hub.session();
		if (!this.running) {
			if (!hub.status().watching.length) hub.cleanup = Promise.all([hub.cleanup, hub.io.release?.()]);
			return;
		}
		this.captureSession = session;
		if (this.wgcActive && prevPid !== undefined && identity?.pid !== prevPid) {
			this.wgcActive = false;
			await session.wgcStop?.(this.target).catch(() => {});
		}
		if (this.backend === "auto") {
			if (this.options.backend !== "poll" && sessionSupports(session, "wgc")) {
				try {
					await session.wgcStart(this.target, this.options.caps);
					this.wgcActive = true;
					this.wgcSeq = 0;
					this.backend = "wgc";
				} catch {
					this.wgcActive = false;
					this.backend = "poll";
				}
			} else {
				this.backend = "poll";
			}
		}

		const started = performance.now();
		const startedAt = Date.now();
		const inputSeqAtStart = this.inputSeq;
		const needInputConfirm = this.confirmedInputSeq < inputSeqAtStart;
		let captured = false;

		if (this.wgcActive) {
			const fast = performance.now() - Math.max(this.lastInputAt, this.lastChangeAt) < LIMITS.fastWindowMs;
			const sliceMs = needInputConfirm || this.forceCaptureRequested ? 40 : fast ? 33 : 60;
			const wgcFrame = await session.wgcWaitFrame(this.target, this.wgcSeq, sliceMs);
			if (!this.running) return;
			if (!wgcFrame) {
				// Silence can settle preparation, but never confirms pixels or input.
				this.recent.push(false);
				if (this.recent.length > 6) this.recent.shift();
			}
			if (wgcFrame) {
				if (wgcFrame.seq > this.wgcSeq) this.wgcSeq = wgcFrame.seq;
				if (wgcFrame.closed || wgcFrame.error) {
					this.wgcActive = false;
					await session.wgcStop?.(this.target).catch(() => {});
					this.backend = "poll";
				} else {
					// The callback time is not the compositor's frame time. A queued
					// pre-action GPU frame may arrive later; only a synchronous capture
					// started after input can currently establish the causal barrier.
					const postInput = false;
					const framePerf = wgcFrame.startedAtMs > 0
						? performance.now() - Math.max(0, Date.now() - wgcFrame.startedAtMs)
						: started;
					this.recordFrame({
						data: wgcFrame.png,
						width: wgcFrame.width,
						height: wgcFrame.height,
						coordinateWidth: wgcFrame.coordinateWidth,
						coordinateHeight: wgcFrame.coordinateHeight,
						covered: wgcFrame.covered,
						screenLocked: wgcFrame.screenLocked,
						changed: wgcFrame.changed,
					}, {
						startedPerf: framePerf,
						startedAtMs: wgcFrame.startedAtMs || startedAt,
						captureMs: wgcFrame.captureMs ?? 0,
						inputSeqAtStart,
						allowConfirmInput: postInput,
						identity,
						backend: "wgc",
						wgcRegions: wgcFrame.regions,
						wgcFull: wgcFrame.full,
						wgcBlank: wgcFrame.blank,
					});
					this.forceCaptureRequested = false;
					captured = true;
				}
			}
		}

		if (needInputConfirm || this.forceCaptureRequested || (!captured && (!this.wgcActive || !this.frame))) {
			while (this.holds > 0 && this.running) await new Promise(resolve => { this.unhold = resolve; });
			if (!this.running) return;
			const capStart = performance.now();
			const capEpoch = Date.now();
			const seqForCap = this.inputSeq;
			const t1 = performance.now();
			const capture = await session.capture(this.target, this.options.caps);
			const t2 = performance.now();
			this.recordFrame(capture, {
				startedPerf: capStart,
				startedAtMs: capEpoch,
				captureMs: t2 - t1,
				inputSeqAtStart: seqForCap,
				allowConfirmInput: this.holds === 0 && this.inputSeq === seqForCap,
				identity,
				backend: this.wgcActive ? "wgc" : "poll",
			});
			this.forceCaptureRequested = false;
		}
		this.stats.lastError = undefined;
		// Settled after a change or input: prepare the likely next observation on the
		// separate preparation worker, without holding up the next capture or racing input.
		const quietElapsed = performance.now() - Math.max(this.lastInputAt, this.lastChangeAt);
		const settled = this.holds === 0 && this.confirmedInputSeq >= this.inputSeq && !this.recent.at(-1)
			&& quietElapsed >= LIMITS.prepareQuietMs
			&& performance.now() - this.prepareAt > LIMITS.prepareEveryMs
			&& (!this.prepared || this.prepared.seq !== this.seq || this.prepared.epoch !== this.epoch);
		if (settled && this.options.prepare !== false && !hub.preparing) {
			hub.preparing = true;
			this.prepare(windows).catch(() => {}).finally(() => { hub.preparing = false; });
		}
	}

	loading() {
		const changed = this.recent.filter(Boolean).length;
		return changed >= 3 ? "animating" : changed ? "changing" : "settled";
	}

	async prepare(windows) {
		if (this.holds > 0 || this.confirmedInputSeq < this.inputSeq) return;
		const session = await this.hub.prepareSession();
		const t0 = performance.now();
		this.prepareAt = t0;
		const seq = this.seq, epoch = this.epoch, inputSeq = this.inputSeq;
		const stillQuiet = () => this.running && this.holds === 0 && this.seq === seq && this.epoch === epoch && this.inputSeq === inputSeq;
		let stalled = false;
		const bounded = (p, fallback) => {
			let timer;
			return Promise.race([p.catch(() => fallback), new Promise(r => { timer = setTimeout(() => { stalled = true; r(fallback); }, LIMITS.prepareMs); })])
				.finally(() => clearTimeout(timer));
		};
		const describe = n => n && { role: n.role, title: n.title, value: n.value, enabled: n.enabled, focused: n.focused, x: n.x, y: n.y, width: n.width, height: n.height };
		const pid = this.identity?.pid;
		const dialogs = (windows ?? []).filter(w => w.pid === pid && String(w.id) !== this.target).map(identityOf).slice(0, 4);
		const controls = [];
		for (const role of ["button", "textfield", "link", "checkbox"]) {
			if (!stillQuiet() || performance.now() - t0 > LIMITS.prepareMs) break;
			const found = await bounded(session.axQuery(this.target, { role, limit: LIMITS.maxControls }), []);
			for (const n of found ?? []) if (controls.length < LIMITS.maxControls) controls.push(describe(n));
		}
		// A global focused-element read can expose another app's text while
		// this window is in the background. Only use focus reported by scoped
		// reads of the watched window; unsupported roles remain unknown.
		const focused = controls.find(n => n.focused === true) ?? null;
		// A provider that did not answer in time may hold the worker: replace it.
		if (stalled) await this.hub.io.resetPrepare?.();
		const ms = performance.now() - t0;
		this.stats.prepares++;
		this.stats.prepareMs += ms;
		// Results for a frame, input or epoch that moved on meanwhile are dropped.
		if (!stillQuiet()) return;
		this.prepared = {
			seq, epoch, at: Date.now(), ms: Math.round(ms),
			focused: focused?.focused === true ? describe(focused) : null,
			dialogs, loading: this.loading(), controls,
		};
	}

	status() {
		const now = performance.now();
		const s = this.stats;
		return {
			target: this.target, running: this.running, seq: this.seq, epoch: this.epoch, backend: this.backend,
			inputSeq: this.inputSeq, confirmedInputSeq: this.confirmedInputSeq,
			window: this.identity, intervalMs: this.interval, loading: this.loading(),
			frameAgeMs: this.frame ? Math.round(now - this.frame.capturedAt) : null,
			confirmedAgeMs: this.confirmedAt ? Math.round(now - this.confirmedAt) : null,
			freshSinceInput: !!this.frame && this.confirmedInputSeq >= this.inputSeq && this.confirmedAt >= this.lastInputAt,
			invalidations: this.invalidations,
			stats: {
				ticks: s.ticks, changes: s.changes, superseded: s.superseded, errors: s.errors, lastError: s.lastError,
				captureMsAvg: s.ticks ? +(s.captureMs / s.ticks).toFixed(1) : null,
				decodeMsAvg: s.changes ? +(s.decodeMs / s.changes).toFixed(1) : null,
				prepares: s.prepares, prepareMsAvg: s.prepares ? +(s.prepareMs / s.prepares).toFixed(1) : null,
			},
		};
	}

	stop() {
		const wasWgc = this.wgcActive;
		this.wgcActive = false;
		this.running = false;
		this.holds = 0;
		this.unhold?.();
		this.wake();
		this.frame = undefined;
		this.prepared = undefined;
		if (wasWgc) Promise.resolve(this.captureSession?.wgcStop?.(this.target)).catch(() => {});
	}
}

export class LiveHub extends EventEmitter {
	/** @param {{ session: () => Promise<any>, prepareSession?: () => Promise<any>, listWindows: () => Promise<any[]|undefined>, release: () => Promise<void>|void }} io */
	constructor(io) {
		super();
		this.setMaxListeners(64);
		this.io = io;
		this.watchers = new Map();
	}

	session() { return this.io.session(); }
	/** Read-only accessibility reads for speculation; one at a time across all watched windows. */
	prepareSession() { return (this.io.prepareSession ?? this.io.session)(); }
	listWindows() { return this.io.listWindows(); }

	start(target, options = {}) {
		target = String(target);
		const existing = this.watchers.get(target);
		if (existing?.running) {
			existing.options = { ...existing.options, ...options };
			existing.wake();
			return existing;
		}
		if ([...this.watchers.values()].filter(w => w.running).length >= LIMITS.maxTargets)
			throw new Error(`LiveLimit: live perception already watches ${LIMITS.maxTargets} windows; stop one with live_stop first; nothing was started`);
		const watcher = new Watcher(this, target, options);
		this.watchers.set(target, watcher);
		return watcher;
	}

	get(target) {
		const w = this.watchers.get(String(target));
		return w?.running ? w : undefined;
	}

	/** Pause capture of a window while input to it is in flight; returns the release function. */
	hold(target) {
		const w = target === undefined ? undefined : this.get(target);
		return w ? w.hold() : () => {};
	}

	/** Note input to a window (or to every watched window when target is unknown). */
	noteInput(target, at = performance.now()) {
		const w = target === undefined ? undefined : this.get(target);
		if (w) w.noteInput(at);
		else for (const x of this.watchers.values()) if (x.running) x.noteInput(at);
	}

	/**
	 * Resolves after the next tick of the target's loop with seq beyond `seq`, or
	 * with any tick when seq is undefined; false on timeout or abort.
	 */
	waitForChange(target, seq, timeoutMs, signal) {
		const w = this.get(target);
		if (!w) return sleep(Math.min(timeoutMs, 25)).then(() => false);
		if (seq !== undefined && w.seq > seq) return Promise.resolve(true);
		return new Promise(resolve => {
			let timer;
			const finish = value => {
				clearTimeout(timer);
				this.off("tick", onTick);
				this.off("stopped", onStop);
				signal?.removeEventListener?.("abort", onAbort);
				resolve(value);
			};
			const onTick = (t, s) => { if (t === w.target && (seq === undefined || s > seq)) finish(true); };
			const onStop = t => { if (t === w.target) finish(false); };
			const onAbort = () => finish(false);
			this.on("tick", onTick);
			this.on("stopped", onStop);
			signal?.addEventListener?.("abort", onAbort);
			timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
			w.wake();
		});
	}

	/**
	 * The newest frame confirmed after `since` (default: the last input to the window)
	 * and at most maxAgeMs before the request. Causal ordering requires `holds === 0`
	 * and `confirmedInputSeq >= inputSeq`; age alone never counts as post-action proof.
	 */
	async freshFrame(target, { since, sinceInputSeq, maxAgeMs = LIMITS.maxAgeMs, timeoutMs = 1000 } = {}) {
		const w = this.get(target);
		if (!w) throw new Error(`LiveNotStarted: live perception is not watching window ${target}; call live_start first`);
		const requiredInputSeq = Math.max(sinceInputSeq ?? 0, w.inputSeq);
		const requestedAt = performance.now();
		const clampedAge = Math.max(0, maxAgeMs ?? LIMITS.maxAgeMs);
		const minTicks = maxAgeMs === 0 ? w.stats.ticks + 1 : 0;
		const isFresh = () => {
			if (!w.frame || w.holds > 0) return false;
			if (w.stats.ticks < minTicks) return false;
			if (w.confirmedInputSeq < Math.max(requiredInputSeq, w.inputSeq) || w.confirmedAt < w.lastInputAt) return false;
			if (since !== undefined) return w.confirmedAt > since;
			if (maxAgeMs === 0) return w.confirmedAt >= requestedAt;
			const now = performance.now();
			return now - w.confirmedAt <= clampedAge;
		};
		const until = performance.now() + timeoutMs;
		if (!isFresh()) {
			w.forceCaptureRequested = true;
			w.wake();
		}
		while (!isFresh()) {
			if (!w.running) throw new Error(`StaleFrame: window ${target} stopped (${w.stats.lastError ?? "stopped"}); no fresh frame`);
			const left = until - performance.now();
			if (left <= 0)
				throw new Error(`StaleFrame: no frame of window ${target} was confirmed within ${timeoutMs} ms of the request; older pixels were not returned`);
			w.forceCaptureRequested = true;
			w.wake();
			await this.waitForChange(target, undefined, Math.min(left, 50));
		}
		return w;
	}

	stop(target) {
		const list = target === undefined ? [...this.watchers.values()] : [this.watchers.get(String(target))].filter(Boolean);
		for (const w of list) {
			w.stop();
			this.watchers.delete(w.target);
		}
		if (![...this.watchers.values()].some(w => w.running)) this.cleanup = Promise.resolve(this.io.release?.()).catch(() => {});
		return list.map(w => w.target);
	}

	drain() { return this.cleanup; }

	status() {
		return { limits: LIMITS, watching: [...this.watchers.values()].map(w => w.status()) };
	}
}
