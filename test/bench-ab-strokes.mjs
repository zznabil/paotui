import { spawn, execFileSync } from "node:child_process";
import { readdirSync, mkdtempSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
// Paired A/B on one server: one gesture with five strokes vs five drag calls, with and without live perception.
// Usage: node test/bench-ab-strokes.mjs <paotui checkout>
const repo = process.argv[2];
const { startServer, textOf } = await import(pathToFileURL(path.join(repo, "test/client.mjs")).href);
const cache = path.join(homedir(), ".nuget/packages/microsoft.web.webview2");
const sdk = path.join(cache, readdirSync(cache)[0]);
const scratch = mkdtempSync(path.join(tmpdir(), "ab-"));
const title = `paotui-ab-${process.pid}`;
const page = pathToFileURL(path.join(repo, "test/fixtures/speed.html")).href + "#canvas";
const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(repo, "test/scorecard-webview2.ps1"), "-NoActivate", "-Title", title, "-Page", page, "-Profile", path.join(scratch, "p"), "-Sdk", sdk], { stdio: "ignore", windowsHide: true });
const s = startServer({ PAOTUI_DATA_DIR: path.join(scratch, "d") }); await s.init();
const J = r => { for (const c of r.content ?? []) { try { return JSON.parse(c.text); } catch {} } };
try {
  const w = J(await s.call("list_windows", { title, wait: 10000 }))[0]; const id = String(w.id);
  let pad; for (let i = 0; i < 80 && !pad; i++) { pad = J(await s.call("ax_find", { target: id, title: "Drawing pad", limit: 1 }))?.[0]; if (!pad) await new Promise(r => setTimeout(r, 150)); }
  const ox = pad.x - w.x, oy = pad.y - w.y;
  const box = (x, y) => [{ x: ox + x, y: oy + y }, { x: ox + x + 80, y: oy + y }, { x: ox + x + 80, y: oy + y + 50 }, { x: ox + x, y: oy + y + 50 }, { x: ox + x, y: oy + y }];
  const shapes = [box(30, 40), box(230, 40), box(430, 40), [{ x: ox + 110, y: oy + 65 }, { x: ox + 230, y: oy + 65 }], [{ x: ox + 310, y: oy + 65 }, { x: ox + 430, y: oy + 65 }]];
  const res = { gesture: [], drags: [], gestureLive: [], dragsLive: [] };
  const runG = async k => { const t = performance.now(); const r = await s.call("gesture", { target: id, frame: "window", kind: "strokes", strokes: shapes }); res[k].push(performance.now() - t); if (r.isError) console.log(textOf(r).slice(0,200)); const sum = r.content.map(c=>{try{return JSON.parse(c.text)}catch{}}).find(x=>x?.kind); if (sum) console.log(k, JSON.stringify(sum.stepMs)); };
  const runD = async k => { const t = performance.now(); for (const p of shapes) await s.call("drag", { target: id, frame: "window", path: p }); res[k].push(performance.now() - t); };
  for (let i = 0; i < 4; i++) { await runG("gesture"); await runD("drags"); }
  await s.call("live_start", { target: id });
  for (let i = 0; i < 4; i++) { await runG("gestureLive"); await runD("dragsLive"); }
  for (const [k, v] of Object.entries(res)) console.log(k, v.map(x => x.toFixed(0)).join(" "));
} finally { s.close(); execFileSync("taskkill.exe", ["/T","/F","/PID", String(child.pid)], { stdio: "ignore", windowsHide: true }); }
