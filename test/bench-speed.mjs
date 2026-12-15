// Live speed benchmark on owned, disposable WebView2 fixtures (test/fixtures/speed.html).
// Usage: node test/bench-speed.mjs --root <paotui checkout> --flow tools|fast --reps 5 [--out file.json]
// "tools" drives only the v0.15.0 tool set, one model turn per call. "fast" drives the
// live-perception, sequence and gesture tools. Both use the same fixtures and checks.
// It never stores screen pixels: only timings, counts and read-back status text.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, cpus, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startServer, textOf } from "./client.mjs";
import { inputObserver } from "./input-observer.mjs";
import { ownedRoot } from "./owned-foreground-identity.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((out, v, i, all) => (v.startsWith("--") ? [...out, [v.slice(2), all[i + 1]]] : out), []));
const root = path.resolve(args.root ?? path.join(here, ".."));
const flow = args.flow ?? "tools";
const reps = Number(args.reps ?? 5);
const only = args.only ? new Set(args.only.split(",")) : undefined;
const startupFamily=only?.size===1?[...only][0]:undefined;
const startupKind=['clock','outline','diagram'].includes(startupFamily)?'canvas':startupFamily==='draft'?'draft':'queue';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const unattended = args.unattended === "true";
const ownerMode = args["owner-ready"] === "true" || unattended;
let observer, ownerArmed = false, ownerStop;
const active = new Set();
let coldInput;
let focusTimer, focusChecking=false;
let readyFile;
let foregroundTransitions;
let finalState;
const cooperativeResults=[];

function sdk() {
	const cache = path.join(process.env.NUGET_PACKAGES || path.join(homedir(), ".nuget", "packages"), "microsoft.web.webview2");
	if (!existsSync(cache)) throw new Error("no cached WebView2 SDK");
	return readdirSync(cache).map(v => path.join(cache, v)).find(d => existsSync(path.join(d, "lib/net462/Microsoft.Web.WebView2.WinForms.dll")));
}

const scratch = mkdtempSync(path.join(tmpdir(), "paotui-speed-"));
readyFile = path.join(scratch,"operator-ready");
const children = [];
function fixture(title, mode) {
 const identityFile=path.join(scratch,title+'-identity.json');
 const returnFile=process.env.PAOTUI_ACCEPTANCE_COOPERATIVE==='1'?path.join(scratch,title+'-return'):undefined;
	const page = `${pathToFileURL(path.join(here, "fixtures", "speed.html")).href}#${mode}`;
	const child = spawn(process.env.PAOTUI_FIXTURE_EXE ?? "powershell.exe", [...(process.env.PAOTUI_FIXTURE_EXE ? [] : ["-NoProfile", "-STA", "-File", path.join(here, "scorecard-webview2.ps1")]),
  ...(unattended && title.endsWith('-'+startupKind) ? [] : ["-NoActivate"]), "-Title", title, "-Page", page, "-Profile", path.join(scratch, title), "-Sdk", sdk(), ...(process.env.PAOTUI_FIXTURE_EXE?['-IdentityFile',identityFile,...(returnFile?['-ReturnFile',returnFile]:[])]:[]), ...(ownerMode && !unattended && title.endsWith("-queue") ? ["-ReadyFile",readyFile] : [])], { stdio: ["ignore", "ignore", "pipe"], windowsHide: !(unattended && title.endsWith('-'+startupKind)) });
 child.returnFile=returnFile;
	child.identityFile=identityFile;
	child.fixtureError = "";
	child.stderr.on("data", data => { child.fixtureError = (child.fixtureError + data).slice(-4000); });
	children.push(child);
	return child;
}
const stopAll = () => {
	for (const c of children) try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(c.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
};
function foregroundRoot(state){const live=children.filter(c=>c.exitCode===null);return ownedRoot(state,live.map(c=>c.pin).filter(Boolean),live.flatMap(c=>{try{return[JSON.parse(readFileSync(c.identityFile,'utf8'))]}catch{return[]}}))}

const env = { PAOTUI_NATIVE_FILE: process.env.PAOTUI_NATIVE_FILE, PAOTUI_AUDIT_WINDOW_ONLY: "1", PAOTUI_DATA_DIR: path.join(scratch, "data"), ...(ownerMode ? {PAOTUI_STOP_ON_REFUSAL:"1"} : {}) };
const server = startServer(env, root);
await server.init();

// Every call is one model turn in the "tools" flow. Record wall time per call.
const calls = [];
async function call(name, a = {}) {
	if(name==='run_sequence'&&process.env.PAOTUI_ACCEPTANCE_REQUIRE_CURRENT==='1')a={...a,requireForeground:true};
	let before;
	if (ownerArmed) {
		if (ownerStop) throw ownerStop;
		const state = await observer.snapshot();
		before=state;
		if (!foregroundRoot(state)) throw (ownerStop=Error("Unexpected foreground; validation stopped without input"));
		if(state.held.length && active.size===0)throw(ownerStop=Error("Held input before call; validation stopped"));
	}
	const t0 = performance.now(), at = Date.now();
 const cooperative=children.find(c=>c.returnFile&&String(c.pin?.id)===String(a.target));
 if(cooperative&&before){const original=foregroundRoot(before);writeFileSync(cooperative.returnFile,`${original.id} ${original.pid}`)}
	let r;
	if (ownerArmed) {const job=server.start(name,a);active.add(job.id);try{r=await job.reply;}finally{active.delete(job.id)}}
	else r=await server.call(name,a);
	if(ownerArmed&&!ownerStop){const after=await observer.snapshot();const a=foregroundRoot(after),b=foregroundRoot(before);if(!a||!b||a.id!==b.id||a.pid!==b.pid){calls.push({name,ms:performance.now()-t0,at,end:Date.now(),error:!!r.isError,errorText:textOf(r).replace(/Foreground is currently held by[^\n]*/g,"Unrelated foreground title omitted").slice(0,1500),handBack:{before:{foreground:before.foreground,pid:before.pid},after:{foreground:after.foreground,pid:after.pid,root:after.root,rootPid:after.rootPid},focusReturn:r.structuredContent?.focusReturn}});throw(ownerStop=Error(`Unexpected focus or failed hand-back after ${name}; validation stopped (before ${before.foreground}/${before.pid}, after ${after.foreground}/${after.pid})`));}}
	const ms = performance.now() - t0;
	const responseText = ownerMode ? textOf(r).replace(/Foreground is currently held by[^\n]*/g, "Unrelated foreground title omitted") : textOf(r);
	calls.push({ name, ms, at, end: Date.now(), error: !!r.isError, ...(r.isError ? { errorText: responseText, ...(!ownerMode ? {structured:r.structuredContent} : {}) } : {}) });
	return { r, ms, text: responseText, json: (() => { try { return JSON.parse(responseText); } catch { return undefined; } })() };
}
/** Per-step receipts of a run_sequence reply, compacted for the bench rows. */
const receipts = r => {
	const item = (r.r.content ?? []).filter(c => c.type === "text").map(c => { try { return JSON.parse(c.text); } catch { return undefined; } }).find(x => x?.steps);
	return item && item.steps.map(st => `${st.action}:${st.status}:${st.ms}ms(lookup ${st.lookup?.via ?? "-"} ${st.lookup?.ms ?? "-"}, act ${st.actMs ?? "-"}, wait ${st.waitMs ?? "-"})`).join(" ");
};
const fail = (r, what) => { if (r.r.isError) throw new Error(`${what}: ${r.text.slice(0, 400)}`); return r; };
// A model's Chromium value route: element_set_value, and when Windows refuses the
// foreground for it (nothing sent), click the field and type instead. Returns turns used.
async function setText(ref, value) {
	const r = await call("element_set_value", { ref, value });
	if (!r.r.isError) return 1;
	if (/^ValueUnconfirmed:/.test(r.text)) {
		// The write may have landed: re-read before anything else.
		const node = fail(await call("ax_element", { ref }), "re-read field").json?.node;
		if (node?.value === value) return 2;
		throw new Error(`value unconfirmed and field reads ${JSON.stringify(node?.value)}`);
	}
	if (!/^BackgroundUnavailable: .*No action was sent/s.test(r.text)) fail(r, "set value");
	fail(await call("element_click", { ref }), "click field");
	fail(await call("type_text", { target: focusedTarget, text: value }), "type value");
	return 3;
}
let focusedTarget;

async function owned(child, title) {
	const until = performance.now() + 45000;
	do {
		const r = await call("list_windows", { title });
		const w = r.json?.find(x => x.pid === child.pid && x.title === title);
		if (w) {child.pin=w;return w;}
		if (child.exitCode !== null || child.signalCode !== null || ownerStop) break;
		await sleep(100);
	} while (performance.now() < until);
	throw new Error(`fixture ${title} did not open (exit ${child.exitCode}): ${child.fixtureError || ownerStop?.message || "startup timeout"}`);
}
async function waitFor(target, query, ms = 10000) {
	const until = performance.now() + ms;
	while (performance.now() < until) {
		const r = await call("ax_find", { target, ...query, limit: 1 });
		if (r.json?.[0]) return r.json[0];
		await sleep(100);
	}
	throw new Error(`fixture element ${JSON.stringify(query)} did not appear: ${children.map(c=>c.fixtureError).filter(Boolean).join(" ")}`);
}

// ---------- tasks ----------
// Each task returns { ok, turns } and leaves the fixture in a checkable state.
const tasks = {
	async queue(win, i) {
		const id = String(win.id);
		const url = `https://example.test/item/${i}`;
		if (flow === "fast") {
			const r = await call("run_sequence", { target: id, steps: [
				{ action: "set_value", find: { role: "textfield", title: "URL", exact: true }, value: url, expect: { value: url } },
				{ action: "press", find: { role: "button", title: "Add to queue", exact: true } },
				{ action: "verify", find: { title: `: ${url}` }, waitMs: 2000 },
			] });
			return { ok: !r.r.isError && /"status": ?"completed"/.test(r.text), turns: 1, detail: r.r.isError ? r.text.slice(0, 300) : receipts(r) };
		}
		focusedTarget = id;
		const field = fail(await call("ax_find", { target: id, role: "textfield", title: "URL", exact: true, limit: 1 }), "find URL").json[0];
		const used = await setText(field.ref, url);
		const add = fail(await call("ax_find", { target: id, role: "button", title: "Add to queue", exact: true, limit: 1 }), "find add").json[0];
		fail(await call("element_press", { ref: add.ref }), "press add");
		const check = await call("ax_find", { target: id, title: `: ${url}`, limit: 1 });
		const status = check.json?.[0] ? undefined : (await call("ax_find", { target: id, role: "statictext", limit: 3 })).text.replace(/\s+/g, " ").slice(0, 300);
		return { ok: !!check.json?.[0], turns: 4 + used, detail: status };
	},
	async draft(win, i) {
		const id = String(win.id);
		const subject = `Draft ${i}`;
		const fields = [["To", "someone@example.test"], ["Subject", subject], ["Body", `Body ${i}`]];
		if (flow === "fast") {
			const r = await call("run_sequence", { target: id, steps: [
				...fields.map(([title, value]) => ({ action: "set_value", find: { role: "textfield", title, exact: true }, value, expect: { value } })),
				{ action: "press", find: { role: "button", title: "Save draft", exact: true } },
				{ action: "verify", find: { title: `Draft saved: ${subject}`, exact: true }, waitMs: 2000 },
			] });
			const sent = await call("ax_find", { target: id, title: "SENT", exact: true, limit: 1 });
			return { ok: !r.r.isError && /"status": ?"completed"/.test(r.text) && !sent.json?.length, turns: 1, detail: r.r.isError ? r.text.slice(0, 300) : receipts(r) };
		}
		focusedTarget = id;
		const found = fail(await call("ax_find", { target: id, role: "textfield" }), "find fields").json;
		let turns = 1;
		for (const [title, value] of fields) {
			const f = found.find(n => n.title === title);
			turns += await setText(f.ref, value);
		}
		const save = fail(await call("ax_find", { target: id, role: "button", title: "Save draft", exact: true, limit: 1 }), "find save").json[0];
		fail(await call("element_press", { ref: save.ref }), "press save");
		const check = await call("ax_find", { target: id, title: `Draft saved: ${subject}`, exact: true, limit: 1 });
		const sent = await call("ax_find", { target: id, title: "SENT", exact: true, limit: 1 });
		return { ok: !!check.json?.[0] && !sent.json?.length, turns: turns + 3 };
	},
	async clock(win, i, pad) {
		// Twelve labels round a circle in the pad, each placed by a click then typed text and Enter.
		const id = String(win.id);
		const cx = pad.x - win.x + pad.width / 2, cy = pad.y - win.y + pad.height / 2;
		const points = Array.from({ length: 12 }, (_, k) => {
			const a = ((k + 1) / 12) * 2 * Math.PI - Math.PI / 2;
			return { x: Math.round(cx + 110 * Math.cos(a)), y: Math.round(cy + 110 * Math.sin(a)), text: `${k + 1}` };
		});
		const before = await labelsCount(id);
		let turns = 1;
		if (flow === "fast") {
			const r = await call("gesture", { target: id, frame: "window", kind: "place", points: points.map(({ x, y }) => ({ x, y })), text: points.map(p => `${p.text}\n`) });
			turns = 1;
			if (r.r.isError) return { ok: false, turns, detail: r.text.slice(0, 300) };
		} else {
			for (const p of points) {
				fail(await call("click", { target: id, frame: "window", x: p.x, y: p.y }), "click label");
				fail(await call("type_text", { target: id, text: `${p.text}\n` }), "type label");
				turns += 2;
			}
		}
		const after = await labelsCount(id);
		return { ok: after - before === 12, turns: turns + 1, detail: `labels ${before}->${after}` };
	},
	async outline(win, i, pad) {
		// A freehand closed outline (wobbly circle) then a fill inside it.
		const id = String(win.id);
		const cx = pad.x - win.x + pad.width / 2, cy = pad.y - win.y + pad.height / 2;
		const before = await padStatus(id);
		let turns = 1;
		if (flow === "fast") {
			const r = await call("gesture", { target: id, frame: "window", kind: "path", segments: [
				{ type: "arc", cx, cy, r: 80, from: 0, to: 360, wobble: 6 },
			] });
			if (r.r.isError) return { ok: false, turns: 1, detail: r.text.slice(0, 300) };
			fail(await call("click", { target: id, frame: "window", x: cx, y: cy, modifiers: ["shift"] }), "fill");
			turns = 2;
		} else {
			const path = Array.from({ length: 49 }, (_, k) => {
				const a = (k / 48) * 2 * Math.PI;
				const r = 80 + 6 * Math.sin(5 * a);
				return { x: Math.round(cx + r * Math.cos(a)), y: Math.round(cy + r * Math.sin(a)) };
			});
			fail(await call("drag", { target: id, frame: "window", path }), "outline");
			fail(await call("click", { target: id, frame: "window", x: cx, y: cy, modifiers: ["shift"] }), "fill");
			turns = 2;
		}
		const after = await padStatus(id);
		return { ok: after.strokes - before.strokes === 1 && after.fills - before.fills === 1, turns: turns + 1, detail: JSON.stringify(after) };
	},
	async diagram(win, i, pad) {
		// Three boxes and two connectors: five strokes.
		const id = String(win.id);
		const ox = pad.x - win.x, oy = pad.y - win.y;
		const box = (x, y) => [{ x: ox + x, y: oy + y }, { x: ox + x + 80, y: oy + y }, { x: ox + x + 80, y: oy + y + 50 }, { x: ox + x, y: oy + y + 50 }, { x: ox + x, y: oy + y }];
		const shapes = [box(30, 40), box(230, 40), box(430, 40), [{ x: ox + 110, y: oy + 65 }, { x: ox + 230, y: oy + 65 }], [{ x: ox + 310, y: oy + 65 }, { x: ox + 430, y: oy + 65 }]];
		const before = await padStatus(id);
		let turns = 0;
		if (flow === "fast") {
			const r = await call("gesture", { target: id, frame: "window", kind: "strokes", strokes: shapes });
			if (r.r.isError) return { ok: false, turns: 1, detail: r.text.slice(0, 300) };
			turns = 1;
		} else {
			for (const s of shapes) { fail(await call("drag", { target: id, frame: "window", path: s }), "shape"); turns++; }
		}
		const after = await padStatus(id);
		return { ok: after.strokes - before.strokes === 5, turns: turns + 1, detail: JSON.stringify(after) };
	},
	async slow(_win, i) {
		const title = `paotui-speed-slow-${process.pid}-${i}`;
		const child = fixture(title, "slow-1500");
		const win = await owned(child, title);
		const id = String(win.id);
		let turns = 1;
		try {
			if (flow === "fast") {
				const r = await call("run_sequence", { target: id, steps: [
					{ action: "press", find: { role: "button", title: "Continue", exact: true }, expect:{find:{title:'Continued',exact:true}}, waitMs: 8000 },
				] });
				return { ok: !r.r.isError && /"status": ?"completed"/.test(r.text), turns: turns + 1, detail: r.r.isError ? r.text.slice(0, 300) : undefined };
			}
			// The model polls: each check is a turn.
			let ref;
			const until = performance.now() + 8000;
			while (!ref && performance.now() < until) {
				const r = await call("ax_find", { target: id, role: "button", title: "Continue", exact: true, limit: 1 });
				turns++;
				ref = r.json?.[0]?.ref;
				if (!ref) await sleep(250);
			}
			if (!ref) return { ok: false, turns };
			fail(await call("element_press", { ref }), "press continue");
			return { ok: true, turns: turns + 1 };
		} finally {
			try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
		}
	},
};

async function padStatus(id) {
	const r = await call("ax_find", { target: id, title: "strokes ", limit: 1 });
	const m = /strokes (\d+) points (\d+) labels (\d+) fills (\d+)/.exec(r.json?.[0]?.title ?? "");
	return m ? { strokes: +m[1], points: +m[2], labels: +m[3], fills: +m[4] } : { strokes: NaN, points: NaN, labels: NaN, fills: NaN };
}
const labelsCount = async id => (await padStatus(id)).labels;

// ---------- run ----------
const results = {};
const stats = xs => {
	const s = [...xs].sort((a, b) => a - b);
	const q = p => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
	const warm = [...xs.slice(1)].sort((a, b) => a - b);
	const wq = p => warm[Math.min(warm.length - 1, Math.ceil(p * warm.length) - 1)];
	return { n: s.length, first: xs[0], p50: q(0.5), p95: q(0.95), min: s[0], max: s.at(-1), warm: { n: warm.length, p50: wq(.5), p95: wq(.95) } };
};
const tag = `paotui-speed-${process.pid}`;
try {
	if (ownerMode) {
		observer=await inputObserver();
		if (unattended) {
			const admission = await observer.snapshot();
			if (admission.idleMs < 5000 || admission.held.length) throw Error("Unattended startup refused: user active or input held");
			observer.onPhysical(() => { ownerStop ??= Error("Physical activity during unattended startup"); });
		}
		observer.onPhysical(()=>{if(ownerArmed){ownerStop=Error("Physical user activity: stopped");for(const id of active)server.cancel(id)}});
	}
	const queueChild = fixture(`${tag}-queue`, "queue");
	const draftChild = fixture(`${tag}-draft`, "draft");
	const canvasChild = fixture(`${tag}-canvas`, "canvas");
	const wins = {
		queue: await owned(queueChild, `${tag}-queue`),
		draft: await owned(draftChild, `${tag}-draft`),
		canvas: await owned(canvasChild, `${tag}-canvas`),
	};
	await waitFor(String(wins.queue.id), { role: "button", title: "Add to queue" });
	await waitFor(String(wins.draft.id), { role: "button", title: "Save draft" });
	// Untimed preparation reads the fields as an agent does before writing; the
	// product warms its Chromium value observer when a read returns a text field.
	await waitFor(String(wins.queue.id), { role: "textfield", title: "URL", exact: true });
	await waitFor(String(wins.draft.id), { role: "textfield", title: "To", exact: true });
	const pad = await waitFor(String(wins.canvas.id), { title: "Drawing pad" });
	if (ownerMode) {
		process.stderr.write(unattended
			? `STARTUP CHECK: ${wins.queue.title}, PID ${wins.queue.pid}, HWND ${wins.queue.id}; normal Windows foreground handoff only.\n`
			: `READY: select ${wins.queue.title}, PID ${wins.queue.pid}, HWND ${wins.queue.id}; click its Begin approved Paotui validation button, then leave all input untouched. This ready cue expires in ten minutes.\n`);
		const deadline=performance.now()+Math.min(600000,Number(args["ready-ms"]??600000));
		if (unattended) {
			if (ownerStop) throw ownerStop;
			const startup = await observer.snapshot();
   if (String(startup.foreground) !== String(wins[startupKind].id) || startup.pid !== wins[startupKind].pid)
				throw Error("Windows refused normal fixture startup foreground; no activation retry or input sent");
		} else while (!existsSync(readyFile)) {if(performance.now()>deadline)throw Error("Owner readiness timeout; nothing sent");await sleep(100)}
		let state=await observer.snapshot();
		const physical=state.physical;
		while(state.idleMs<5000){await sleep(50);state=await observer.snapshot();if(state.physical!==physical)throw Error("User activity during quiet admission; nothing sent")}
  const admissionWin=unattended?wins[startupKind]:wins.queue;
  if(state.held.length||String(state.foreground)!==String(admissionWin.id)||state.pid!==admissionWin.pid)throw Error("Owner handoff identity or held-input check failed; nothing sent");
		ownerArmed=true;
		focusTimer=setInterval(async()=>{
			if(!ownerArmed||focusChecking||ownerStop)return;focusChecking=true;
   try{const s=await observer.snapshot();if(!foregroundRoot(s)){ownerStop=Error(`Unexpected foreground during call; stopped (HWND ${s.foreground}, PID ${s.pid}, root ${s.root}/${s.rootPid}${s.image?`, isolated image ${s.image}`:''})`);for(const id of active)server.cancel(id)}}
			catch(error){ownerStop=error;for(const id of active)server.cancel(id)}finally{focusChecking=false}
		},20);
  if(!unattended||!startupFamily||startupFamily==='queue'){
  const url="https://example.test/owner-cold-input";
		const cold=await call("run_sequence",{target:String(wins.queue.id),steps:[
			{action:"focus",find:{role:"textfield",title:"URL",exact:true},expect:{focused:true}},
			{action:"type",find:{role:"textfield",title:"URL",exact:true},text:url,expect:{value:url}},
			{action:"press",find:{role:"button",title:"Add to queue",exact:true},expect:{find:{title:`: ${url}`}}}
		]});
		coldInput={ms:cold.ms,ok:!cold.r.isError,detail:receipts(cold)};
		fail(cold,"cold owned input");
  }
	}
	if (flow === "fast") fail(await call("live_start", { target: String(wins.canvas.id) }), "live_start");
	 taskFamilies: for (const [name, run] of Object.entries(tasks)) {
		if (only && !only.has(name)) continue;
		const win = name === "clock" || name === "outline" || name === "diagram" ? wins.canvas : wins[name];
		const rows = [];
		for (let i = 0; i < reps; i++) {
			const start = calls.length;
			const t0 = performance.now();
			let out;
			try { out = await run(win, i, pad); } catch (error) { out = { ok: false, turns: NaN, detail: error.message.slice(0, 300) }; }
			const ms = performance.now() - t0;
			const own = calls.slice(start);
			rows.push({ ms, ok: out.ok, turns: out.turns, calls: own.length, errors: own.filter(c => c.error).length, detail: out.detail });
			process.stderr.write(`${name} #${i}: ${out.ok ? "ok" : "FAIL"} ${ms.toFixed(0)} ms turns=${out.turns}${out.detail && (!out.ok || process.env.BENCH_VERBOSE) ? ` ${out.detail}` : ""}\n`);
   if(ownerMode&&!out.ok){
    if(!ownerStop&&win&&/ValueUnconfirmed/.test(out.detail??''))try{const read=await server.call('ax_find',{target:String(win.id),role:'textfield',limit:20});out.readBack=JSON.parse(textOf(read));rows.at(-1).readBack=out.readBack}catch{}
    ownerStop??=Error("Task failed or refused; no automatic retry");results[name]={wall:stats(rows.map(r=>r.ms)),success:rows.filter(r=>r.ok).length,reps,turns:stats(rows.map(r=>r.turns)),rows};break taskFamilies}
		}
		results[name] = { wall: stats(rows.map(r => r.ms)), success: rows.filter(r => r.ok).length, reps, turns: stats(rows.map(r => r.turns)), rows };
	}
	// Simultaneous independent windows: the queue and draft tasks on two windows at once.
	if ((!only || only.has("parallel")) && !ownerStop) {
		const rows = [];
		for (let i = 0; i < reps; i++) {
			const t0 = performance.now();
			const [a, b] = await Promise.all([tasks.queue(wins.queue, reps + i).catch(e => ({ ok: false, detail: e.message })), tasks.draft(wins.draft, reps + i).catch(e => ({ ok: false, detail: e.message }))]);
			const ms = performance.now() - t0;
			rows.push({ ms, ok: a.ok && b.ok, turns: (a.turns ?? 0) + (b.turns ?? 0), detail: `${a.detail ?? ""} ${b.detail ?? ""}`.trim() || undefined });
			process.stderr.write(`parallel #${i}: ${a.ok && b.ok ? "ok" : "FAIL"} ${ms.toFixed(0)} ms\n`);
			if(ownerMode&&(!a.ok||!b.ok)){ownerStop??=Error("Parallel task failed or refused; stopped");break}
		}
		results.parallel = { wall: stats(rows.map(r => r.ms)), success: rows.filter(r => r.ok).length, reps, turns: stats(rows.map(r => r.turns)), rows };
	}
	if (flow === "fast"&&!ownerStop) await call("live_stop", {});
} catch(error) {
	if(!ownerMode)throw error;
 ownerStop??=error;
} finally {
	ownerArmed=false;
	clearInterval(focusTimer);
	// Windows-reported foreground transitions, for correlation with the epoch call timeline.
	if(unattended&&observer)try{foregroundTransitions=await observer.transitions()}catch(error){foregroundTransitions={error:error.message}}
	if(observer)try{finalState=await observer.snapshot()}catch{}
	for(const child of children)if(child.returnFile)try{cooperativeResults.push(JSON.parse(readFileSync(child.returnFile+'.result','utf8')))}catch{}
	server.close();
	stopAll();
	await observer?.close();
	await sleep(500);
	try { rmSync(scratch, { recursive: true, force: true }); } catch {}
}
// Per-tool latency across the run (local MCP round trip; no model or network time).
const perTool = {};
for (const c of calls) (perTool[c.name] ??= []).push(c.ms);
const summary = {
	flow, root, reps, when: new Date().toISOString(), node: process.version,
	modelCalls: 0, turnsMeaning: "Estimated planner turns from tool-call grouping; no model was invoked",
	ownerAttended:ownerMode && !unattended, unattended, requireForeground:process.env.PAOTUI_ACCEPTANCE_REQUIRE_CURRENT==='1',finalState, cooperativeFixtureReturn:process.env.PAOTUI_ACCEPTANCE_COOPERATIVE==='1', cooperativeResults, stopped:ownerStop?.message,
	coldInput,
	machine: { cpus: cpus().length, cpu: cpus()[0]?.model, ramGiB: Math.round(totalmem() / 2 ** 30) },
	tasks: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, { ...v, rows: undefined }])),
	tools: Object.fromEntries(Object.entries(perTool).map(([k, v]) => [k, stats(v)])),
	rows: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.rows])),
	failures: calls.filter(c => c.error),
	...(unattended ? { foregroundTransitions, timeline: calls.map(({ name, at, end, error }) => ({ name, at, end, error })) } : {}),
};
const out = JSON.stringify(summary, null, 1);
if (args.out) writeFileSync(args.out, out);
console.log(JSON.stringify({ tasks: summary.tasks, tools: summary.tools }, null, 1));
if (ownerStop || Object.values(results).some(r => r.success !== r.reps)) process.exitCode = 1;
