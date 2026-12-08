// Real OMP dispatch and native Windows smoke; touches only owned scratch windows.
// Run: PAOTUI_NATIVE_FILE=<patched addon> bun test/live-omp-verification.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { textOf } from "./client.mjs";

assert.equal(process.platform, "win32", "this smoke requires Windows");
const temp = process.argv[3] ?? mkdtempSync(path.join(os.tmpdir(), "paotui-advisory-"));
if (process.argv[2] !== "--child") {
	const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", temp], { stdio: "inherit" });
	rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	if (result.error) throw result.error;
	if (result.status === 0) console.log("PASS owned scratch data removed after OMP exits");
	process.exit(result.status ?? 1);
}
const title = `paotui-advisory-${process.pid}`;
const commandFile = path.join(temp, "command.txt");
const countFile = path.join(temp, "count.txt");
const quote = value => value.replaceAll("'", "''");
const fixture = [
	"Add-Type -AssemblyName System.Windows.Forms;",
	`Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition 'using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public class ScratchCover : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x21) { m.Result = (IntPtr)3; return; } // WM_MOUSEACTIVATE: MA_NOACTIVATE, deliver click.
        base.WndProc(ref m);
    }
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
}';`,
	`$f=New-Object Windows.Forms.Form; $f.Text='${title}'; $f.SetBounds(100,100,460,280);`,
	"$a=New-Object Windows.Forms.TextBox; $a.Name='first'; $a.SetBounds(20,30,380,30); $f.Controls.Add($a);",
	"$b=New-Object Windows.Forms.TextBox; $b.Name='result'; $b.SetBounds(20,100,380,30); $f.Controls.Add($b);",
	"$c=New-Object Windows.Forms.Button; $c.Text='Click check'; $c.SetBounds(20,160,200,30); $f.Controls.Add($c);",
	"$script:clicks=0; $c.Add_Click({$script:clicks++; $b.Text='clicked '+$script:clicks});",
	"$label=New-Object Windows.Forms.Label; $label.Text='Cannot focus'; $label.SetBounds(240,160,150,30); $f.Controls.Add($label);",
	`$cover=New-Object ScratchCover; $cover.Text='${title}-cover'; $cover.FormBorderStyle='None'; $cover.TopMost=$true; $cover.StartPosition='Manual';`,
	`$script:covered=0; $cover.Add_MouseDown({$script:covered++; [IO.File]::WriteAllText('${quote(countFile)}',[string]$script:covered)});`,
	"$timer=New-Object Windows.Forms.Timer; $timer.Interval=50; $started=Get-Date;",
	`$timer.Add_Tick({if(((Get-Date)-$started).TotalSeconds -gt 60){$cover.Close(); $f.Close()}; if(Test-Path '${quote(commandFile)}'){`,
	`Remove-Item '${quote(commandFile)}'; $cover.Bounds=$f.Bounds; $cover.Show($f);`,
	`$centre=$c.PointToScreen([Drawing.Point]::new([int]($c.Width/2),[int]($c.Height/2)));`,
	`$hit=[ScratchCover]::WindowFromPoint($centre); [IO.File]::WriteAllText('${quote(commandFile)}.hit',[string]$hit.ToInt64())}});`,
	"$f.Add_Shown({$a.Focus()}); $timer.Start(); [void]$f.ShowDialog(); $cover.Dispose();",
].join(" ");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const root = fileURLToPath(new URL("../", import.meta.url));
const manager = new MCPManager(root, undefined, 0);
let session, callId = 0;
const toolName = original => {
	const tool = manager.getTools().find(tool => tool.mcpServerName === "paotui" && tool.mcpToolName === original);
	assert.ok(tool, `real MCP tool ${original} is discovered`);
	return tool.name;
};
const execute = async (name, args, context) => {
	const tool = session.getToolForEvalBridge(name);
	assert.ok(tool, `enabled host tool ${name}`);
	const result = await tool.execute(`advisory-${++callId}`, args, undefined, undefined, context);
	return { ...result, isError: result.isError || result.details?.isError,
		content: result.details?.rawContent ?? result.content, structuredContent: result.details?.structuredContent ?? result.structuredContent };
};
const client = {
	async init() {
		await manager.mountServer("paotui", { type: "stdio", command: process.env.PAOTUI_TEST_NODE ?? "node",
			args: [path.join(root, "server", "index.mjs")],
			env: { PAOTUI_DATA_DIR: path.join(temp, "data"), PAOTUI_TAKEOVER: "prefer",
				...(process.env.PAOTUI_NATIVE_FILE ? { PAOTUI_NATIVE_FILE: process.env.PAOTUI_NATIVE_FILE } : {}) } });
		({ session } = await createAgentSession({ cwd: temp, agentDir: path.join(temp, "agent"),
			settings: Settings.isolated({ "mcp.evalNamespaces": true }), sessionManager: SessionManager.inMemory(temp), bindProcessState: false,
			model: buildModel({ id: "fixture-no-model-requests", name: "Fixture", api: "openai-completions", provider: "openai",
				baseUrl: "http://127.0.0.1:1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }),
			mcpManager: manager, mcpTools: manager.getTools(), enableLsp: false, enableIrc: false, disableExtensionDiscovery: true,
			extensions: [], rules: [], skills: [], contextFiles: [], noContextFiles: true,
			prewalk: false, suppressAutoPrewalk: true, cacheWarming: false, autoTitle: false }));
		await initializeExtensions(session, { mode: "print" });
	},
	call: (name, args, context) => execute(toolName(name), args, context),
	async close() {
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await session?.dispose({ mnemopiConsolidateTimeoutMs: 1000, drainTimeoutMs: 1000 });
		await manager.disconnectAll();
		AgentStorage.close();
	},
};
let child, fixtureErrors = "";
const okay = async (name, args = {}) => {
	const result = await client.call(name, args);
	assert.ok(!result.isError, textOf(result));
	return result;
};
const nodes = async (target, role, title) => JSON.parse(textOf(await okay("ax_find", { target, role, ...(title ? { title, exact: true } : {}) })));
try {
	await client.init();
	child = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", fixture], { stdio: ["ignore", "ignore", "pipe"] });
	child.stderr.on("data", chunk => { fixtureErrors += chunk; });
	const windows = JSON.parse(textOf(await okay("list_windows", { title, wait: 9000 })));
	const win = windows.find(window => window.title === title && window.pid === child.pid);
	assert.ok(win, fixtureErrors || "owned scratch window appears");
	const fields = await nodes(win.id, "textfield");
	assert.equal(fields.length, 2);
	const ref = fields[0].ref;
	for (const value of ["cold start", "without receipt", "second write"]) {
		const reply = await okay("element_set_value", { ref, value });
		assert.equal((await nodes(win.id, "textfield")).find(field => field.ref === ref).value, value);
		assert.deepEqual(reply.structuredContent.inputVerification.captures.map(capture => capture.phase), ["before", "after"]);
		assert.equal(reply.structuredContent.inputVerification.blocking, false);
		const images = reply.content.filter(part => part.type === "image");
		const captures = reply.structuredContent.inputVerification.captures;
		assert.equal(images.length, captures.filter(capture => capture.captured).length);
		if (value === "cold start" && images.length < 2)
			assert.ok(reply.structuredContent.inputVerification.warnings.length, "cold capture failures are reported without vetoing the write");
		else assert.equal(images.length, 2, "an unobscured owned window supplies both audit images");
		console.log(`PASS OMP native write and readback: ${value}; ${images.length} audit images`);
		if (process.env.PAOTUI_TEST_EVIDENCE_DIR) {
			mkdirSync(process.env.PAOTUI_TEST_EVIDENCE_DIR, { recursive: true });
			const image = reply.content.filter(part => part.type === "image").at(-1);
			if (image) writeFileSync(path.join(process.env.PAOTUI_TEST_EVIDENCE_DIR, "owned-scratch.png"), Buffer.from(image.data, "base64"));
		}
	}
	const evalReply = await execute("eval", { language: "js", code:
		`await paotui.element_set_value({ref:${JSON.stringify(ref)},value:"namespace write"})` });
	assert.ok(!evalReply.isError, textOf(evalReply));
	assert.equal((await nodes(win.id, "textfield")).find(field => field.ref === ref).value, "namespace write");
	console.log("PASS real OMP eval namespace dispatch writes without a receipt");
	for (const policy of ["deny", "prompt"]) {
		const context = { settings: Settings.isolated({ "tools.approval": { [toolName("element_set_value")]: policy } }) };
		let reply;
		try { reply = await client.call("element_set_value", { ref, value: "must not write" }, context); }
		catch (error) { reply = { content: [{ type: "text", text: error.message }] }; }
		assert.match(textOf(reply), /denied|requires approval|blocked|not permitted/i);
		assert.equal((await nodes(win.id, "textfield")).find(field => field.ref === ref).value, "namespace write");
		console.log(`PASS real OMP ${policy} approval still prevents delivery`);
	}
	const [label] = await nodes(win.id, "statictext", "Cannot focus");
	assert.ok(label);
	const focus = await okay("element_focus", { ref: label.ref });
	assert.match(textOf(focus), /FocusUnconfirmed|focus could not be confirmed/i);
	console.log("PASS non-focusable native label reports a warning without refusing the focus request");
	const [button] = await nodes(win.id, "button", "Click check");
	assert.ok(button);
	const point = { target: win.id, frame: "window", x: Math.floor(button.x - win.x + button.width / 2), y: Math.floor(button.y - win.y + button.height / 2), takeover: true };
	await okay("click", point);
	assert.ok((await nodes(win.id, "textfield")).some(field => field.value === "clicked 1"));
	console.log("PASS one native pointer click changes the owned scratch button once");
	writeFileSync(commandFile, "cover");
	let cover;
	for (let tries = 0; tries < 40 && !cover; tries++) {
		await pause(50);
		cover = JSON.parse(textOf(await okay("list_windows", { title }))).find(window => window.title === `${title}-cover` && window.pid === child.pid);
	}
	assert.ok(cover, fixtureErrors || "owned covering window appears");
	assert.equal(readFileSync(`${commandFile}.hit`, "utf8"), String(cover.id), "Win32 hit-test identifies the owned cover at the button centre");
	const covered = await okay("click", point);
	assert.match(textOf(covered), /pointer point does not hit the intended window/i);
	for (let tries = 0; tries < 40 && !existsSync(countFile); tries++) await pause(25);
	assert.equal(readFileSync(countFile, "utf8"), "1", "the covering owned window receives input exactly once");
	assert.ok((await nodes(win.id, "textfield")).some(field => field.value === "clicked 1"), "the intended button was not clicked again");
	console.log("PASS occluded native pointer warns, sends once and does not falsely claim the intended button acted");
} finally {
	if (child?.pid && child.exitCode === null) {
		const closed = new Promise(resolve => child.once("close", resolve));
		child.kill();
		await closed;
		const remaining = JSON.parse(textOf(await okay("list_windows", { title })));
		assert.equal(remaining.some(window => window.pid === child.pid), false, "owned scratch windows are closed");
		console.log("PASS owned scratch process and windows are closed");
	}
	await client.close();
	process.chdir(root);
}
process.exit(0);
