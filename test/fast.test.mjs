// Live perception, cached lookups, guarded sequences and gestures against stand-ins: no desktop.
import assert from "node:assert/strict";
import net from "node:net";
import { beforeEach, test } from "node:test";
import { encodePng } from "../server/blank.mjs";
import { AxCache, nodeMatches, queryKey } from "../server/ax-cache.mjs";
import { MAX_POINTS, placements, samplePath, sampleStroke } from "../server/gesture.mjs";
import { LiveHub, changedRegions, identityChanges } from "../server/live.mjs";
import { LiveStream, messageReader } from "../server/live-stream.mjs";

process.env.PAOTUI_CALL_TIMEOUT_MS = "4000";
process.env.PAOTUI_AX_TIMEOUT_MS = "1000";
process.env.PAOTUI_TAKEOVER = "fallback";
const { callTool, cancelRequest, shutdown, useNative } = await import("../server/tools.mjs");

const sleep = ms => new Promise(r => setTimeout(r, ms));
const img = (w, h, fill = 0) => ({ width: w, height: h, rgba: Buffer.alloc(w * h * 4, fill) });

// ---------- pure helpers ----------
test("changedRegions finds changed tiles and merges neighbours", () => {
	const a = img(128, 64), b = img(128, 64);
	assert.deepEqual(changedRegions(a, b).regions, []);
	b.rgba[(10 * 128 + 10) * 4] = 255; // tile (0,0)
	b.rgba[(10 * 128 + 40) * 4] = 255; // tile (1,0), adjacent
	b.rgba[(50 * 128 + 120) * 4] = 255; // tile (3,1), apart
	const { regions, tiles } = changedRegions(a, b);
	assert.equal(tiles, 3);
	assert.deepEqual(regions, [{ x: 0, y: 0, width: 64, height: 32 }, { x: 96, y: 32, width: 32, height: 32 }]);
	assert.equal(changedRegions(undefined, b).full, true);
	assert.equal(changedRegions(img(64, 64), b).full, true, "a size change is a full change");
	const c = img(512, 32), d = img(512, 32, 0);
	for (let t = 0; t < 16; t += 2) d.rgba[(t * 32 + 1) * 4] = 9; // eight separate tiles
	assert.ok(changedRegions(c, d, 32, 3).regions.length <= 3, "rects merge down to the cap");
});

test("identityChanges names moves, resizes, navigation, process reuse and closing", () => {
	const w = { id: "1", pid: 5, title: "A", x: 0, y: 0, width: 10, height: 10 };
	assert.deepEqual(identityChanges(w, { ...w }), []);
	assert.deepEqual(identityChanges(w, { ...w, x: 3 }), ["moved"]);
	assert.deepEqual(identityChanges(w, { ...w, width: 11 }), ["resized"]);
	assert.deepEqual(identityChanges(w, { ...w, title: "B" }), ["title"]);
	assert.deepEqual(identityChanges(w, { ...w, pid: 6 }), ["process"]);
	assert.deepEqual(identityChanges(w, undefined), ["closed"]);
	assert.deepEqual(identityChanges(undefined, w), []);
});

test("samplePath follows pointer speed and keeps corners", () => {
	const fast = samplePath({ x: 0, y: 0 }, [{ type: "line", x: 600, y: 0 }], { speed: 3000 });
	const slow = samplePath({ x: 0, y: 0 }, [{ type: "line", x: 600, y: 0 }], { speed: 300 });
	assert.ok(slow.length > fast.length * 5, `${slow.length} vs ${fast.length}`);
	assert.deepEqual(fast.at(-1), { x: 600, y: 0 });
	const corner = samplePath({ x: 0, y: 0 }, [{ type: "line", x: 100, y: 0 }, { type: "line", x: 100, y: 100 }]);
	assert.equal(sampleStroke([{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 50, y: 50 }]).length, 3, "strokes keep their points without a speed");
	assert.ok(corner.some(p => p.x === 100 && p.y === 0), "the corner is kept");
	const circle = samplePath(undefined, [{ type: "arc", cx: 50, cy: 50, r: 40 }]);
	assert.ok(circle.length >= 24, "a circle keeps enough points to stay round");
	const end = circle.at(-1), start = circle[0];
	assert.ok(Math.hypot(end.x - start.x, end.y - start.y) < 1, "a full arc closes");
	const curve = samplePath({ x: 0, y: 0 }, [{ type: "bezier", c1: { x: 0, y: 100 }, c2: { x: 100, y: 100 }, x: 100, y: 0 }]);
	assert.deepEqual(curve.at(-1), { x: 100, y: 0 });
	const long = samplePath({ x: 0, y: 0 }, [{ type: "line", x: 100000, y: 0 }], { speed: 100 });
	assert.ok(long.length <= MAX_POINTS);
	assert.throws(() => samplePath({ x: 0, y: 0 }, [{ type: "spiral" }]), /InvalidArguments: unknown segment type.*nothing was sent/);
	assert.throws(() => sampleStroke([{ x: 1, y: 1 }]), /at least two points/);
});

test("placements make clock rings and grids", () => {
	const ring = placements({ ring: { cx: 100, cy: 100, r: 50, count: 12 } });
	assert.equal(ring.length, 12);
	assert.deepEqual(ring[11], { x: 100, y: 50 }, "12 o'clock is last, as on a clock face");
	assert.deepEqual(ring[2], { x: 150, y: 100 }, "3 o'clock is third");
	assert.equal(placements({ grid: { x: 0, y: 0, cols: 3, rows: 2, dx: 10, dy: 20 } }).length, 6);
	assert.throws(() => placements({ grid: { x: 0, y: 0, cols: 300, rows: 2, dx: 1, dy: 1 } }), /at most 200/);
	assert.throws(() => placements({}), /points, ring or grid/);
});

test("nodeMatches keeps ax_find matching rules", () => {
	const n = { role: "textfield", nativeRole: "Edit", title: "Subject line", value: "Hi" };
	assert.ok(nodeMatches(n, { role: "textfield", title: "subject" }));
	assert.ok(nodeMatches(n, { role: "edit" }), "native role alias");
	assert.ok(!nodeMatches(n, { role: "textfield", title: "subject", exact: true }));
	assert.ok(nodeMatches(n, { title: "Subject Line", exact: true }));
	assert.ok(!nodeMatches(n, { role: "button" }));
	const cache = new AxCache(2);
	cache.set("1", { title: "a" }, { ref: "e1" });
	cache.set("1", { title: "b" }, { ref: "e2" });
	cache.set("2", { title: "a" }, { ref: "e3" });
	assert.equal(cache.entries.size, 2, "bounded");
	assert.equal(cache.get("1", { title: "a" }), undefined, "oldest evicted");
	cache.invalidate("2");
	assert.equal(cache.get("2", { title: "a" }), undefined);
	assert.notEqual(queryKey("1", { title: "a" }), queryKey("1", { title: "a", exact: true }));
});

// ---------- live hub ----------
function fakeIo(frames) {
	let windows = [{ id: "7", pid: 3, title: "T", x: 0, y: 0, width: 64, height: 32 }];
	let block;
	const session = {
		async capture() {
			if (block) await block;
			const pixels = frames.current;
			return { data: encodePng(pixels), width: pixels.width, height: pixels.height, coordinateWidth: pixels.width, coordinateHeight: pixels.height };
		},
		async axFocused() { return null; },
		async axQuery() { return []; },
	};
	return {
		io: { session: async () => session, listWindows: async () => windows, release() {} },
		setWindows: w => { windows = w; },
		block: p => { block = p; },
	};
}

test("live frames are fresh only after the last input, and never stale", async () => {
	const frames = { current: img(64, 32, 1) };
	const { io, block } = fakeIo(frames);
	const hub = new LiveHub(io);
	try {
		hub.start("7", { fastIntervalMs: 16, idleIntervalMs: 40, prepare: false });
		const w = await hub.freshFrame("7", { timeoutMs: 1000 });
		assert.equal(w.frame.seq, 1);
		frames.current = img(64, 32, 2);
		hub.noteInput("7");
		const after = await hub.freshFrame("7", { timeoutMs: 1000 });
		assert.ok(after.confirmedAt > after.lastInputAt);
		assert.equal(after.frame.seq, 2);
		assert.deepEqual(after.frame.regions, [{ x: 0, y: 0, width: 64, height: 32 }]);
		// A capture that never returns: the next fresh read fails instead of returning older pixels.
		let release;
		block(new Promise(r => { release = r; }));
		await sleep(80);
		hub.noteInput("7");
		await assert.rejects(hub.freshFrame("7", { timeoutMs: 120 }), /^Error: StaleFrame: .*older pixels were not returned/);
		release();
	} finally {
		hub.stop();
	}
});

test("an idle window's own small change is not hidden by an old confirmation", async () => {
	const frames = { current: img(64, 32, 1) };
	const { io } = fakeIo(frames);
	const hub = new LiveHub(io);
	try {
		// Slow capture schedule: the watcher would not look again for a second.
		hub.start("7", { fastIntervalMs: 1000, idleIntervalMs: 1000, prepare: false });
		assert.equal((await hub.freshFrame("7")).frame.seq, 1);
		// The app changes a few pixels by itself: no input, no tick yet.
		const next = img(64, 32, 1);
		next.rgba[0] ^= 0xff;
		frames.current = next;
		await sleep(150);
		assert.equal((await hub.freshFrame("7", { maxAgeMs: 10_000 })).frame.seq, 1, "an unbounded age accepts the old confirmation");
		const t0 = performance.now();
		const w = await hub.freshFrame("7");
		assert.equal(w.frame.seq, 2, "the default age bound captures again");
		assert.deepEqual(w.frame.regions, [{ x: 0, y: 0, width: 32, height: 32 }]);
		assert.ok(performance.now() - t0 < 500, "without waiting for the idle schedule");
	} finally {
		hub.stop();
	}
});

test("a one-digit update immediately after a fresh frame survives silence with an explicit capture barrier", async () => {
	const frames = { current: img(64, 32, 1) };
	const { io } = fakeIo(frames);
	const hub = new LiveHub(io);
	try {
		hub.start("7", { fastIntervalMs: 1000, idleIntervalMs: 1000, prepare: false });
		const before = (await hub.freshFrame("7")).frame.seq;
		const next = img(64, 32, 1);
		next.rgba[4] ^= 0xff;
		frames.current = next;
		const after = await hub.freshFrame("7", { maxAgeMs: 0 });
		assert.equal(after.frame.seq, before + 1);
		assert.deepEqual(after.frame.regions, [{ x: 0, y: 0, width: 32, height: 32 }]);
		const ticks = after.stats.ticks;
		await hub.freshFrame("7", { maxAgeMs: 0 });
		assert.ok(after.stats.ticks > ticks, "zero age requests another read even within the same millisecond");
		assert.equal(after.frame.seq, before + 1, "unchanged ticks retain the digit update");
	} finally { hub.stop(); }
});

test("a late WGC callback cannot establish post-action ordering", async () => {
	const frames = { current: img(64, 32, 1) };
	const { io } = fakeIo(frames);
	const s = await io.session();
	let seq = 0, release;
	s.wgcStart = async () => {};
	s.wgcStop = async () => {};
	s.wgcWaitFrame = async () => {
		await sleep(10);
		return { seq: ++seq, png: encodePng(img(64,32,1)), width:64, height:32, coordinateWidth:64, coordinateHeight:32, startedAtMs:Date.now() };
	};
	const hub = new LiveHub(io);
	try {
		hub.start("7", { prepare:false });
		await hub.freshFrame("7");
		s.capture = async () => { await new Promise(resolve => { release = resolve; }); return { data:encodePng(img(64,32,2)), width:64, height:32, coordinateWidth:64, coordinateHeight:32 }; };
		const pending = hub.freshFrame("7", { maxAgeMs:0, timeoutMs:80 });
		hub.noteInput("7");
		await assert.rejects(pending, /StaleFrame/);
		assert.ok(hub.get("7").confirmedInputSeq < hub.get("7").inputSeq);
		release();
		const w = await hub.freshFrame("7");
		assert.equal(w.confirmedInputSeq, w.inputSeq);
	} finally { hub.stop(); release?.(); }
});

test("stopping WGC closes the existing session without opening a replacement capture worker", async () => {
	const { io } = fakeIo({ current:img(64,32,1) });
	const s = await io.session();
	let opens = 0, stops = 0, release;
	io.session = async () => { opens++; return s; };
	io.release = () => new Promise(resolve => { release = resolve; });
	s.wgcStart = async () => {};
	s.wgcStop = async () => { stops++; };
	s.wgcWaitFrame = async () => { await sleep(10); return { seq:1, png:encodePng(img(64,32,1)), width:64, height:32, coordinateWidth:64, coordinateHeight:32, startedAtMs:Date.now() }; };
	const hub = new LiveHub(io);
	hub.start("7", { prepare:false });
	await hub.freshFrame("7");
	const before = opens;
	hub.stop();
	let drained = false;
	const done = hub.drain().then(() => { drained = true; });
	await sleep(20);
	assert.equal(opens, before);
	assert.equal(stops, 1);
	assert.equal(drained, false, "stop waits for resource release when the caller drains");
	release();
	await done;
});

test("live perception invalidates on moves and stops when the window closes", async () => {
	const frames = { current: img(64, 32, 1) };
	const { io, setWindows } = fakeIo(frames);
	const hub = new LiveHub(io);
	const seen = [];
	hub.on("invalidate", (target, reasons) => seen.push([target, ...reasons]));
	try {
		const w = hub.start("7", { fastIntervalMs: 16, idleIntervalMs: 30, prepare: false });
		await hub.freshFrame("7");
		setWindows([{ id: "7", pid: 3, title: "T", x: 5, y: 0, width: 64, height: 32 }]);
		hub.noteInput("7");
		await hub.freshFrame("7");
		assert.deepEqual(seen, [["7", "moved"]]);
		assert.equal(w.epoch, 2);
		setWindows([{ id: "7", pid: 9, title: "T", x: 5, y: 0, width: 64, height: 32 }]);
		hub.noteInput("7");
		await hub.freshFrame("7");
		assert.deepEqual(seen.at(-1), ["7", "process"]);
		setWindows([]);
		hub.noteInput("7");
		await assert.rejects(hub.freshFrame("7", { timeoutMs: 500 }), /StaleFrame|LiveNotStarted/);
		assert.deepEqual(seen.at(-1), ["7", "closed"]);
		assert.equal(hub.get("7"), undefined);
	} finally {
		hub.stop();
	}
});

test("live perception is bounded to four windows", () => {
	const { io } = fakeIo({ current: img(8, 8) });
	const hub = new LiveHub(io);
	try {
		for (const id of ["1", "2", "3", "4"]) hub.start(id, { prepare: false });
		assert.throws(() => hub.start("5"), /LiveLimit: .*nothing was started/);
		hub.stop("1");
		hub.start("5", { prepare: false });
	} finally {
		hub.stop();
	}
});

test("speculative focus never reads the user's unrelated foreground element", async () => {
	const { io } = fakeIo({current:img(64,32,1)});
	const s = await io.session();
	let globalReads = 0;
	s.axFocused = async () => { globalReads++; throw new Error("unrelated content must not be read"); };
	s.axQuery = async (_target,q) => q.role === "textfield" ? [{role:"textfield",title:"Owned field",value:"fixture text",focused:true}] : [];
	const hub = new LiveHub(io);
	try {
		const w=hub.start("7",{prepare:false});
		await hub.freshFrame("7");
		await w.prepare([{id:"7",pid:3,focused:false}]);
		assert.equal(globalReads,0);
		assert.equal(w.prepared.focused.title,"Owned field");
		assert.equal(w.prepared.focused.value,"fixture text");
	} finally {hub.stop();}
});

// ---------- private stream ----------
function connect(pipe) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(pipe, () => resolve(socket));
		socket.once("error", reject);
	});
}

test("the live pipe needs the token and keeps only the newest unsent frame", async () => {
	const stream = await new LiveStream().listen();
	try {
		assert.match(stream.pipe, /^\\\\\.\\pipe\\paotui-live-/);
		const bad = await connect(stream.pipe);
		const badData = [];
		bad.on("data", d => badData.push(d));
		const closed = new Promise(r => bad.once("close", r));
		bad.on("error", () => {});
		bad.write("not-the-token\n");
		await closed;
		assert.equal(badData.length, 0, "an unauthenticated client receives nothing");
		const good = await connect(stream.pipe);
		const got = [];
		good.on("data", messageReader((header, payload) => got.push([header, payload.length])));
		good.write(`${stream.token}\n`);
		while (!got.length) await sleep(5);
		assert.equal(got[0][0].type, "hello");
		good.pause(); // backpressure: unsent frames are superseded
		const big = Buffer.alloc(4 * 1024 * 1024, 1);
		for (let i = 0; i < 6; i++) stream.publish({ type: "frame", seq: i }, big);
		good.resume();
		await sleep(300);
		const frames = got.filter(([h]) => h.type === "frame").map(([h]) => h.seq);
		assert.equal(frames.at(-1), 5, "the newest frame arrives");
		assert.ok(frames.length < 6, `superseded frames are dropped (${frames})`);
		assert.ok(stream.info().superseded > 0);
		assert.equal(stream.info().rejected, 1);
		good.destroy();
	} finally {
		await stream.close();
	}
});

// ---------- tools against a stand-in addon ----------
let impl, log;
class FakeSession {
	constructor() {
		return new Proxy(this, {
			get(target, key) {
				if (key in target) return target[key];
				if (typeof key !== "string" || key === "then") return undefined;
				return async (...args) => {
					log.push([key, ...args]);
					if (!impl[key]) throw new Error(`fake has no ${key}`);
					return impl[key](...args);
				};
			},
		});
	}
	capabilities = { backend: "win32", takeover: true };
	get features() { return impl.features ?? {}; }
	screenState = {};
	get escapeStops() { return impl.escapeStops ?? 0; }
	verificationWarnings = [];
	setRunDeadline() {}
	cancel() {}
	close() { return Promise.resolve(); }
}
useNative({ DesktopSession: FakeSession });

const WIN = { id: "9", pid: 4, title: "Form", app: "Fixture", x: 0, y: 0, width: 400, height: 300, focused: true };
let nextId = 0;
const call = (name, args, requestId = ++nextId) => callTool(name, args, { requestId });
const reportOf = r => JSON.parse((r.content ?? []).filter(c => c.type === "text").map(c => c.text).find(t => t.startsWith("{") && t.includes('"steps"')));
const called = name => log.filter(c => c[0] === name);

beforeEach(async () => {
	await shutdown(10);
	log = [];
	const nodes = {
		e1: { ref: "e1", role: "textfield", nativeRole: "Edit", title: "URL", value: "", enabled: true, x: 10, y: 10, width: 100, height: 20 },
		e2: { ref: "e2", role: "button", nativeRole: "Button", title: "Add", enabled: true, x: 120, y: 10, width: 40, height: 20 },
		e3: { ref: "e3", role: "button", nativeRole: "Button", title: "Send", enabled: true, x: 170, y: 10, width: 40, height: 20 },
		e4: { ref: "e4", role: "statictext", nativeRole: "Text", title: "Queued 0", enabled: true, x: 10, y: 40, width: 100, height: 20 },
	};
	impl = {
		nodes,
		listWindows: async () => [WIN],
		axAttributes: async () => [["FrameworkId", "STRING(WinForm)"], ["IsEnabled", "BOOL(true)"]],
		axQuery: async (target, q) => Object.values(nodes).filter(n => nodeMatches(n, { ...q, exact: false })).map(n => ({ ...n })),
		axNode: async ref => ({ ...nodes[ref] }),
		axSetValue: async (ref, value) => { nodes[ref].value = value; },
		axPerform: async ref => {
			if (ref === "e2") nodes.e4.title = `Queued 1: ${nodes.e1.value}`;
			if (ref === "e3") nodes.e4.title = "SENT";
		},
		axElementAt: async () => undefined,
		capture: async () => { throw new Error("CaptureFailed: none"); },
		click: async () => ({}),
		typeText: async () => ({}),
		keyChord: async () => ({}),
		drag: async () => ({}),
	};
});

test("run_sequence enters text, submits and verifies in one call with receipts", async () => {
	const r = await call("run_sequence", { target: "9", steps: [
		{ action: "set_value", find: { role: "textfield", title: "URL", exact: true }, value: "https://a.test" },
		{ action: "press", find: { role: "button", title: "Add", exact: true } },
		{ action: "verify", find: { title: "Queued 1: https://a.test", exact: true } },
	] });
	const report = reportOf(r);
	assert.equal(report.status, "completed");
	assert.deepEqual(report.steps.map(s => s.status), ["ok", "ok", "ok"]);
	assert.equal(report.steps[0].observed.value, "https://a.test");
	assert.equal(called("axSetValue").length, 1);
	assert.equal(called("axPerform").length, 1);
	// Sequence steps always search the whole window: a cached ref cannot prove that no duplicate appeared.
	const again = reportOf(await call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add", exact: true } },
	] }));
	assert.equal(again.steps[0].lookup.via, "search");
});

test("a duplicate target that appears after an earlier lookup stops the sequence before any press", async () => {
	const q = { role: "button", title: "Add", exact: true };
	// Seed every lookup path: a plain find, an explicit cached find and a completed sequence.
	reportOf(await call("run_sequence", { target: "9", steps: [{ action: "verify", find: q }] }));
	await call("ax_find", { target: "9", ...q });
	await call("ax_find", { target: "9", ...q, cache: true });
	impl.nodes.e9 = { ...impl.nodes.e2, ref: "e9", x: 300 };
	await assert.rejects(call("run_sequence", { target: "9", steps: [{ action: "press", find: q }] }),
		error => /Ambiguous: 2 elements match/.test(error.message));
	assert.equal(called("axPerform").length, 0, "neither duplicate was pressed");
});

test("input to a window drops its cached refs", async () => {
	const cached = async () => /cache: (\w+)/.exec((await call("ax_find", { target: "9", title: "Add", cache: true })).content[1].resource.text)[1];
	await cached();
	assert.equal(await cached(), "cache");
	await call("element_press", { ref: "e2" });
	assert.equal(await cached(), "search", "the press may have changed the window, so the ref is searched again");
});

test("run_sequence stops before a consequential press without approval", async () => {
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "set_value", find: { role: "textfield", title: "URL" }, value: "x" },
		{ action: "press", find: { role: "button", title: "Send", exact: true } },
		{ action: "verify", find: { title: "SENT" } },
	] }), error => {
		assert.match(error.message, /^run_sequence approval_required: 1\/3 steps ok/);
		assert.match(error.message, /ApprovalRequired: "Send" looks consequential; nothing was sent/);
		assert.deepEqual(error.structured.steps.map(s => s.status), ["ok", "diverged", "not_run"]);
		return true;
	});
	assert.equal(called("axPerform").length, 0, "the Send press never went out");
	const ok = reportOf(await call("run_sequence", { target: "9", steps: [{ action: "press", find: { role: "button", title: "Send", exact: true }, approved: true }] }));
	assert.equal(ok.status, "completed");
});

test("run_sequence stops on ambiguity and on a failed postcondition, never replaying", async () => {
	await assert.rejects(call("run_sequence", { target: "9", steps: [{ action: "press", find: { role: "button" } }] }),
		error => /Ambiguous: 2 elements match/.test(error.message) && error.structured.steps[0].candidates.length === 2);
	assert.equal(called("axPerform").length, 0);
	impl.axPerform = async () => {}; // the page ignores the press
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" }, expect: { find: { title: "Queued 1" } }, timeoutMs: 150 },
		{ action: "press", find: { role: "button", title: "Add" } },
	] }), error => {
		assert.match(error.message, /Postcondition: step 1 .* did not reach/);
		assert.match(error.message, /will not be replayed/);
		assert.deepEqual(error.structured.steps.map(s => s.status), ["diverged", "not_run"]);
		return true;
	});
	assert.equal(called("axPerform").length, 1, "the diverged press was sent once and not repeated");
});

test("run_sequence waits for a slow control, and stops when the user moves to another app", async () => {
	setTimeout(() => { impl.nodes.e5 = { ref: "e5", role: "button", nativeRole: "Button", title: "Continue", enabled: true, x: 1, y: 1, width: 5, height: 5 }; }, 120);
	const slow = reportOf(await call("run_sequence", { target: "9", steps: [{ action: "press", find: { role: "button", title: "Continue" }, waitMs: 2000 }] }));
	assert.equal(slow.status, "completed");
	assert.ok(slow.steps[0].lookup.waitedMs >= 100);
	let n = 0;
	impl.listWindows = async () => (n++ < 3 ? [WIN] : [{ ...WIN, focused: false }, { id: "50", pid: 77, title: "User app", focused: true }]);
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" } },
		{ action: "press", find: { role: "button", title: "Add" } },
	] }), /UserActivity: the foreground moved to id 50/);
});

test("run_sequence stops on Escape between steps", async () => {
	impl.axPerform = async () => { impl.escapeStops = 1; };
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" } },
		{ action: "press", find: { role: "button", title: "Add" } },
	] }), error => {
		assert.match(error.message, /^run_sequence user_stopped/);
		assert.match(error.message, /UserStopped: the user pressed Escape/);
		return true;
	});
	assert.equal(called("axPerform").length, 1);
});

test("Escape refuses every input call that was already queued, then lets new calls run", async () => {
	let first = true;
	impl.axPerform = async () => {
		if (first) { first = false; await sleep(50); impl.escapeStops = 1; }
	};
	const queued = [call("element_press", { ref: "e2" }), call("element_press", { ref: "e2" }), call("element_press", { ref: "e2" })];
	const settled = await Promise.allSettled(queued);
	assert.equal(settled[0].status, "fulfilled");
	assert.match(settled[1].reason.message, /^UserStopped: the user pressed Escape/);
	assert.match(settled[2].reason.message, /^UserStopped: the user pressed Escape while element_press was waiting in the queue; nothing was sent/);
	assert.equal(called("axPerform").length, 1, "nothing queued behind the Escape went out");
	await call("element_press", { ref: "e2" });
	assert.equal(called("axPerform").length, 2, "a call made after the stop was reported runs normally");
});

test("a cancel during a stuck before-input audit replies at once and sends nothing", async () => {
	impl.capture = () => new Promise(() => {}); // the target stops answering capture
	const id = "audit-cancel";
	const reply = call("element_press", { ref: "e2" }, id);
	await sleep(100);
	const t0 = performance.now();
	cancelRequest(id);
	await assert.rejects(reply, /^Error: Cancelled: element_press was cancelled before it started; nothing was sent/);
	assert.ok(performance.now() - t0 < 100, `replied in ${(performance.now() - t0).toFixed(0)} ms`);
	assert.equal(called("axPerform").length, 0);
});

test("gesture places a clock ring with labels in one call", async () => {
	const r = await call("gesture", { target: "9", kind: "place", ring: { cx: 200, cy: 150, r: 100, count: 12 }, text: Array.from({ length: 12 }, (_, i) => `${i + 1}\n`), takeover: false });
	assert.equal(called("click").length, 12);
	assert.equal(called("typeText").length, 12);
	assert.deepEqual(called("typeText").slice(0, 2).map(c => c[2]), ["1\n", "2\n"]);
	const summary = JSON.parse(r.content.filter(c => c.type === "text").map(c => c.text).find(t => t.startsWith("{")));
	assert.equal(summary.steps, 24);
	assert.equal(summary.takeover, false);
});

test("gesture draws paths and strokes with native drags", async () => {
	await call("gesture", { target: "9", kind: "path", start: { x: 10, y: 10 }, segments: [{ type: "bezier", c1: { x: 10, y: 100 }, c2: { x: 100, y: 100 }, x: 100, y: 10 }], takeover: false });
	await call("gesture", { target: "9", kind: "strokes", strokes: [[{ x: 1, y: 1 }, { x: 50, y: 1 }], [{ x: 1, y: 5 }, { x: 1, y: 60 }]], takeover: false });
	const drags = called("drag");
	assert.equal(drags.length, 3);
	assert.ok(drags[0][2].length > 4, "the curve is sampled");
	await assert.rejects(call("gesture", { target: "desktop", kind: "path", start: { x: 0, y: 0 }, segments: [{ type: "line", x: 5, y: 5 }] }), /needs a window id target/);
});

test("a cancelled gesture stops between steps and reports partial delivery", async () => {
	impl.click = async () => { await sleep(40); return {}; };
	const id = ++nextId;
	const running = callTool("gesture", { target: "9", kind: "place", grid: { x: 1, y: 1, cols: 10, rows: 1, dx: 5, dy: 5 }, takeover: false }, { requestId: id });
	await sleep(100);
	const t0 = performance.now();
	cancelRequest(id);
	await assert.rejects(running, /Cancelled/);
	assert.ok(performance.now() - t0 < 1500);
	assert.ok(called("click").length < 10, `stopped after ${called("click").length} clicks`);
});

test("run_sequence stops when the app opens a dialogue, unless the step expected it", async () => {
	const dialog = { id: "31", pid: 4, title: "Confirm", app: "Fixture", focused: false };
	let open = false;
	impl.listWindows = async () => (open ? [WIN, dialog] : [WIN]);
	impl.axPerform = async () => { open = true; };
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" } },
		{ action: "press", find: { role: "button", title: "Add" } },
	] }), error => {
		assert.match(error.message, /DialogOpened: id 31 "Confirm"/);
		assert.deepEqual(error.structured.steps.map(s => s.status), ["ok", "diverged"]);
		assert.deepEqual(error.structured.steps[1].dialogs, [{ id: "31", title: "Confirm", pid: 4 }]);
		return true;
	});
	assert.equal(called("axPerform").length, 1);
	open = false;
	const ok = reportOf(await call("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" }, expect: { dialog: true } },
		{ action: "verify", find: { role: "button", title: "Add" } },
	] }));
	assert.equal(ok.status, "completed");
});

test("a sequence cancelled between steps sends nothing more", async () => {
	impl.axPerform = async () => { await sleep(150); };
	const id = ++nextId;
	const running = callTool("run_sequence", { target: "9", steps: [
		{ action: "press", find: { role: "button", title: "Add" } },
		{ action: "press", find: { role: "button", title: "Add" } },
		{ action: "press", find: { role: "button", title: "Add" } },
	] }, { requestId: id });
	await sleep(60);
	cancelRequest(id);
	await assert.rejects(running, /Cancelled/);
	await sleep(400);
	assert.ok(called("axPerform").length <= 1, `sent ${called("axPerform").length} presses after cancel`);
	// A cancel that arrives before the call starts sends nothing.
	const early = ++nextId;
	const queued = callTool("run_sequence", { target: "9", steps: [{ action: "press", find: { role: "button", title: "Add" } }] }, { requestId: early });
	cancelRequest(early);
	await assert.rejects(queued, /Cancelled/);
	assert.ok(called("axPerform").length <= 1);
});

test("cancelling a sequence pause replies before the pause ends and sends no following action", async () => {
	const id = ++nextId;
	const running = callTool("run_sequence", {target:"9",steps:[{action:"wait",ms:1000},{action:"press",find:{title:"Add",exact:true}}]}, {requestId:id});
	await sleep(30);
	const started = performance.now();
	cancelRequest(id);
	await assert.rejects(running,/Cancelled/);
	assert.ok(performance.now()-started<600,"cancellation must not wait for the one-second pause");
	assert.equal(called("axPerform").length,0);
});

test("ax_find cache: true replies exactly as ax_find and reuses only single-element replies", async () => {
	const plain = async q => JSON.parse((await call("ax_find", { target: "9", ...q })).content[0].text);
	const cached = async q => {
		const r = await call("ax_find", { target: "9", ...q, cache: true });
		return { nodes: JSON.parse(r.content[0].text), via: /cache: (\w+)/.exec(r.content[1].resource.text)[1] };
	};
	for (const q of [{ role: "button" }, { title: "Add" }, { title: "Queued" }, { role: "button", title: "Nope" }]) {
		const a = await plain(q), b = await cached(q);
		assert.deepEqual(b.nodes.map(n => n.ref), a.map(n => n.ref), JSON.stringify(q));
	}
	assert.equal((await cached({ title: "Add" })).via, "cache", "a single-element reply is reused");
	assert.equal((await cached({ role: "button" })).via, "search", "several matches are never cached");
	impl.nodes.e2.x = 500; // the control moved: the cached ref is not trusted
	assert.notEqual((await cached({ title: "Add" })).via, "cache");
});

test("automatic lookup does not hide a new higher-ranked match or a same-title replacement process", async () => {
	const q = { target: "9", role: "button", title: "Ad", limit: 1 };
	assert.equal(JSON.parse((await call("ax_find", q)).content[0].text)[0].ref, "e2");
	impl.nodes.e5 = { ...impl.nodes.e2, ref: "e5", title: "Ad", x: 220 };
	assert.equal(JSON.parse((await call("ax_find", q)).content[0].text)[0].ref, "e5", "the new exact match outranks the old substring");
	impl.listWindows = async () => [{ ...WIN, pid: 99 }];
	delete impl.nodes.e2;
	delete impl.nodes.e5;
	assert.deepEqual(JSON.parse((await call("ax_find", q)).content[0].text), []);
});

test("native gesture batching sends a partial batch once and never replays its completed prefix", async () => {
	impl.features = { takeoverBatch: true };
	impl.capture = async () => ({ data: encodePng(img(400, 300)), width: 400, height: 300, coordinateWidth: 400, coordinateHeight: 300 });
	impl.takeoverBatch = async (_target, steps) => ({
		completed: 1, total: steps.length, stepMs: [4], error: "the user intervened", errorCode: "UserIntervened",
	});
	await assert.rejects(call("gesture", { target: "9", frame: "window", kind: "place", takeover: true, points: [{ x: 20, y: 30 }, { x: 40, y: 30 }] }), /UserIntervened/);
	assert.equal(called("takeoverBatch").length, 1);
	assert.equal(called("click").length, 0);
});

test("timed gesture leases cover the planned waits instead of expiring at the old five-second floor", async () => {
	impl.features={takeoverBatch:true};
	impl.takeoverBatch=async(_target,steps)=>({completed:steps.length,total:steps.length,stepMs:steps.map(()=>1)});
	await call("gesture",{target:"9",kind:"keys",takeover:true,sequence:Array.from({length:4},()=>({waitMs:2000}))});
	assert.ok(called("takeoverBatch")[0][3].maxLeaseMs>=9000);
});

test("a native batch activation refusal never downgrades a retry to advisory single-step takeover", async () => {
	impl.features = { takeoverBatch:true };
	impl.capture = async () => ({data:encodePng(img(400,300)),width:400,height:300,coordinateWidth:400,coordinateHeight:300});
	impl.takeoverBatch = async () => { throw new Error("InputFailed: Windows refused to activate the exact target window 9; no input was sent"); };
	await assert.rejects(call("gesture", { target:"9", kind:"place", frame:"window", points:[{x:20,y:30}], takeover:true }), /refused to activate/);
	assert.equal(called("takeoverBatch").length,3,"only the original and two proven-unsent activation attempts run");
	assert.equal(called("click").length,0,"the older native takeover path is never used");
});

test("guarded foreground tools refuse older addons instead of using unguarded native input", async () => {
	impl.capture = async () => ({data:encodePng(img(400,300)),width:400,height:300,coordinateWidth:400,coordinateHeight:300});
	await assert.rejects(call("gesture",{target:"9",kind:"place",frame:"window",points:[{x:20,y:30}],takeover:true}),/NativeFeatureUnavailable/);
	await assert.rejects(call("run_sequence",{target:"9",steps:[{action:"keys",keys:"a",takeover:true}]}),/NativeFeatureUnavailable/);
	await assert.rejects(call("run_sequence",{target:"9",steps:[{action:"focus",find:{title:"URL",exact:true}}]}),/NativeFeatureUnavailable/);
	assert.equal(called("click").length,0);
	assert.equal(called("keyChord").length,0);
	assert.equal(called("axFocus").length,0);
});

test("a sequence ends its single lease after divergence and reports a cleanup failure", async () => {
	impl.features = { takeoverLease: true };
	impl.beginTakeoverLease = async () => ({});
	impl.endTakeoverLease = async () => { throw new Error("previous foreground vanished"); };
	await assert.rejects(call("run_sequence", { target: "9", steps: [
		{ action: "keys", keys: "a", takeover: true },
		{ action: "keys", keys: "b", takeover: true },
	] }), error => /FocusRestore/.test(error.message) && /previous foreground vanished/.test(error.structured.leaseCleanupError));
	assert.equal(called("beginTakeoverLease").length, 1);
	assert.equal(called("endTakeoverLease").length, 1);
	assert.equal(called("keyChord").length, 2);
});

test("requireForeground uses only the native current-window admission",async()=>{
 impl.features={takeoverLease:true,currentForegroundLease:true};
 impl.beginCurrentForegroundLease=async()=>({activated:false});impl.endTakeoverLease=async()=>({handedBack:false});
 await call('run_sequence',{target:'9',requireForeground:true,steps:[{action:'keys',keys:'a'}]});
 assert.equal(called('beginCurrentForegroundLease').length,1);assert.equal(called('beginTakeoverLease').length,0);assert.equal(called('keyChord').length,1);
});
test("requireForeground fails closed on older native without borrowing",async()=>{
 impl.features={takeoverLease:true};
 await assert.rejects(call('run_sequence',{target:'9',requireForeground:true,steps:[{action:'keys',keys:'a'}]}),/NativeFeatureUnavailable/);
 assert.equal(called('beginTakeoverLease').length,0);assert.equal(called('keyChord').length,0);
});
test("requireForeground never retries a native foreground race as a takeover",async()=>{
 impl.features={takeoverLease:true,currentForegroundLease:true};
 impl.beginCurrentForegroundLease=async()=>{throw Error('ForegroundRequired: no input or activation was sent')};
 await assert.rejects(call('run_sequence',{target:'9',requireForeground:true,steps:[{action:'keys',keys:'a'}]}),/ForegroundRequired/);
 assert.equal(called('beginCurrentForegroundLease').length,1);assert.equal(called('beginTakeoverLease').length,0);assert.equal(called('keyChord').length,0);
});

test("stream reader rejects oversized headers before buffering their body", () => {
	const read = messageReader(() => assert.fail("oversized message delivered"));
	const header = Buffer.alloc(4);
	header.writeUInt32LE(0xffffffff);
	assert.throws(() => read(header), /header too large/);
});

test("closing live stream also closes unauthenticated sockets and clears authentication timers", async () => {
	const stream = new LiveStream();
	await stream.listen();
	const socket = net.connect(stream.pipe);
	socket.on("error", () => {});
	await new Promise(resolve => socket.once("connect", resolve));
	try {
		for (let i = 0; i < 50 && !stream.pending.size; i++) await sleep(5);
		assert.equal(stream.pending.size, 1);
	} finally { await stream.close(); socket.destroy(); }
	assert.equal(stream.pending.size, 0);
	assert.equal(stream.clients.size, 0);
	socket.destroy();
});
