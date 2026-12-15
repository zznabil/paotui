// One MCP call: focus a field, enter text, submit to a local owned fixture and verify the result.
// No model is invoked. Enter's historical latency and current foreground gate are in docs/speed-turn2.md.
// Usage: node test/demo-sequence.mjs [--out file.json]. Prints the run_sequence receipts.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startServer, textOf } from "./client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : undefined;
const enter = process.argv.includes("--enter");
const cache = path.join(process.env.NUGET_PACKAGES || path.join(homedir(), ".nuget", "packages"), "microsoft.web.webview2");
const sdk = readdirSync(cache).map(v => path.join(cache, v)).find(d => existsSync(path.join(d, "lib/net462/Microsoft.Web.WebView2.WinForms.dll")));
const scratch = mkdtempSync(path.join(tmpdir(), "paotui-demo-"));
const title = `paotui-demo-${process.pid}`;
const page = `${pathToFileURL(path.join(here, "fixtures", "speed.html")).href}#queue`;
const child = spawn("powershell.exe", ["-NoProfile", "-STA", "-File", path.join(here, "scorecard-webview2.ps1"), "-NoActivate", "-Title", title, "-Page", page, "-Profile", path.join(scratch, "p"), "-Sdk", sdk], { stdio: "ignore", windowsHide: true });
const server = startServer({ PAOTUI_DATA_DIR: path.join(scratch, "d") });
await server.init();
const json = r => { for (const c of r.content ?? []) try { return JSON.parse(c.text); } catch {} };
try {
	const win = json(await server.call("list_windows", { title, wait: 10000 }))[0];
	const target = String(win.id);
	const url = "https://example.test/demo";
	const t0 = performance.now();
	const r = await server.call("run_sequence", { target, steps: [
		{ action: "focus", find: { role: "textfield", title: "URL", exact: true }, waitMs: 8000, expect: { focused: true } },
		{ action: "set_value", find: { role: "textfield", title: "URL", exact: true }, value: url },
		enter
			? { action:"keys", find:{role:"textfield",title:"URL",exact:true}, keys:"enter", expect:{ find:{title:`Queued 1: ${url}`,exact:true} } }
			: { action: "press", find: { role: "button", title: "Add to queue", exact: true }, expect: { find: { title: `Queued 1: ${url}`, exact: true } } },
		{ action: "verify", find: { role: "listitem", title: url, exact: true } },
	] });
	const report = r.isError ? r.structuredContent ?? textOf(r) : JSON.parse(r.content.map(c => c.text).find(t => t?.includes('"steps"')));
	const result = { wallMs: Math.round(performance.now() - t0), modelCalls: 0, estimatedPlannerTurns:1, isError: !!r.isError, report };
	console.log(JSON.stringify(result, null, 1));
	if (out) writeFileSync(out, JSON.stringify(result, null, 1));
} finally {
	server.close();
	try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true }); } catch {}
	setTimeout(() => { try { rmSync(scratch, { recursive: true, force: true }); } catch {} }, 500);
}
