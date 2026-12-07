// Real OMP dispatch and native Windows evidence. Requires an exclusive desktop slot.
// Run: bun test/live-omp-verification.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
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
import extension from "../server/omp-extension.mjs";

assert.equal(process.platform, "win32", "this evidence requires Windows");
const root = fileURLToPath(new URL("../", import.meta.url));
const temp = process.argv[3] ?? mkdtempSync(path.join(os.tmpdir(), "paotui-observation-"));
if (process.argv[2] !== "--child") {
	for (const mode of ["mounted", "namespace"]) {
		const childTemp = path.join(temp, mode);
		mkdirSync(childTemp, { recursive: true });
		const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", childTemp, mode], { stdio: "inherit" });
		if (result.error || result.status !== 0) {
			rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
			if (result.error) throw result.error;
			process.exit(result.status ?? 1);
		}
	}
	rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
	process.exit(0);
}
const namespaceMode = process.argv[4] === "namespace";
console.log(`# real host presentation: ${namespaceMode ? "production-default MCP eval namespaces" : "mounted MCP tools"}`);
const title = `paotui-observation-${process.pid}`;
const commandFile = path.join(temp, "command.txt"), ackFile = path.join(temp, "ack.txt");
const psPath = value => value.replaceAll("'", "''");
const fixture = [
	"Add-Type -AssemblyName System.Windows.Forms;",
	`$f=New-Object Windows.Forms.Form; $f.Text='${title}'; $f.Width=460; $f.Height=250;`,
	"$a=New-Object Windows.Forms.TextBox; $a.Name='first'; $a.SetBounds(20,30,380,30); $f.Controls.Add($a);",
	"$b=New-Object Windows.Forms.TextBox; $b.Name='second'; $b.SetBounds(20,100,380,30); $f.Controls.Add($b);",
	"$script:changes=0; $script:clicks=0; $c=New-Object Windows.Forms.Button; $c.Text='Click check'; $c.SetBounds(20,150,200,30); $c.Add_Click({$script:clicks++; $b.Text='clicked '+$script:clicks}); $f.Controls.Add($c);",
	"$f.Add_Shown({$a.Focus()});",
	"$timer=New-Object Windows.Forms.Timer; $timer.Interval=50; $started=Get-Date;",
	`$timer.Add_Tick({if(((Get-Date)-$started).TotalSeconds -gt 120){$f.Close()}; if(Test-Path '${psPath(commandFile)}'){`,
	`$cmd=[IO.File]::ReadAllText('${psPath(commandFile)}'); Remove-Item '${psPath(commandFile)}';`,
	"if($cmd -eq 'change'){$script:changes++; $a.Text='fixture changed '+$script:changes}; if($cmd -eq 'move'){$f.Left+=25};",
	`[IO.File]::WriteAllText('${psPath(ackFile)}',$cmd)}}); $timer.Start(); [void]$f.ShowDialog();`,
].join(" ");
let session, child, manager;
let callId = 0, revision, lastReceipt;
const actions = [];
const text = result => result.content?.filter(item => item.type === "text").map(item => item.text).join("\n") ?? "";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const pass = name => console.log(`PASS ${name}`);
const mutate = async command => {
	rmSync(ackFile, { force: true }); writeFileSync(commandFile, command);
	for (let tries = 0; tries < 100 && !existsSync(ackFile); tries++) await pause(25);
	assert.equal(readFileSync(ackFile, "utf8"), command, "the owned fixture applies the requested change");
};
try {
	manager = new MCPManager(root, undefined, 0);
	await manager.mountServer("paotui", { type: "stdio", command: process.env.PAOTUI_TEST_NODE ?? "node",
		args: [path.join(root, "server", "index.mjs"), "--require-observation"], env: { PAOTUI_DATA_DIR: path.join(temp, "data") } });
	const tools = manager.getTools();
	const name = original => {
		const tool = tools.find(candidate => candidate.mcpServerName === "paotui" && candidate.mcpToolName === original);
		assert.ok(tool, `real MCP tool ${original} is discovered`); return tool.name;
	};
	const monitor = pi => {
		pi.on("tool_call", async event => {
			if (event.toolName === name("element_set_value")) actions.push(event.input);
			const tool = pi.getAllTools().find(tool => tool.name === event.toolName);
			if (revision && tool?.mcpServerName === "paotui" && tool.mcpReadOnlyHint !== true) return await revision(event);
		});
		pi.on("tool_result", event => { lastReceipt = event.details?.structuredContent?.paotuiObservation ?? lastReceipt; });
	};
	({ session } = await createAgentSession({ cwd: temp, agentDir: path.join(temp, "agent"),
		settings: Settings.isolated({ "tools.commands": true, "mcp.evalNamespaces": namespaceMode }), sessionManager: SessionManager.inMemory(temp), bindProcessState: false,
		model: buildModel({ id: "fixture-no-model-requests", name: "Fixture", api: "openai-completions", provider: "openai", baseUrl: "http://127.0.0.1:1", reasoning: false,
			input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10000, maxTokens: 1000 }),
		mcpManager: manager, mcpTools: tools, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true,
		extensions: [extension, monitor], rules: [], skills: [], contextFiles: [], noContextFiles: true,
		prewalk: false, suppressAutoPrewalk: true, cacheWarming: false, autoTitle: false,
		...(namespaceMode ? {} : { toolNames: ["bash", "eval", ...tools.map(tool => tool.name)], mountedToolNames: tools.map(tool => tool.name) }) }));
	await initializeExtensions(session, { mode: "print" });
	const execute = async (toolName, args, context) => {
		const tool = session.getToolForEvalBridge(toolName);
		assert.ok(tool, `enabled host tool ${toolName}`);
		try { return await tool.execute(`verification-${++callId}`, args, undefined, undefined, context); }
		catch (error) { return { isError: true, content: [{ type: "text", text: error.message }] }; }
	};
	const call = (original, args = {}) => execute(name(original), args);
	const okay = async (original, args) => {
		const result = await call(original, args); assert.ok(!result.isError && !result.details?.isError, text(result)); return result;
	};
	const refused = async (run, label) => {
		const result = await run(); assert.match(text(result), /Paotui verification|ObservationRequired/, label + ": " + text(result)); pass(label);
	};
	const writeName = name("element_set_value");
	await refused(() => call("element_set_value", { ref: "e0", value: "denied" }), "direct dispatch blocks missing evidence");
	for (const command of namespaceMode ? [] : [
		`${writeName} --ref e0 --value denied`,
		`'${writeName}' --ref e0 --value denied`,
		`${writeName} --ref "$(printf e0)" --value denied`,
		`${writeName} --help; ${writeName} --ref e0 --value denied`,
	]) await refused(() => execute("bash", { command }), `mounted dispatch: ${command}`);
	if (!namespaceMode) {
		const beforeHelp = actions.length;
		const help = await execute("bash", { command: `${writeName} --help` });
		assert.match(text(help), /ref/);
		const inert = await execute("bash", { command: `printf '%s' '${writeName} --ref e0 --value inert'` });
		assert.match(text(inert), /inert/);
		assert.equal(actions.length, beforeHelp, "help and quoted documentation dispatch no Paotui action");
		pass("sole help and inert quoted documentation do not fire the action gate");
	}
	for (const args of namespaceMode ? [
		{ language: "js", code: `await paotui.element_set_value({ref:"e0",value:"denied"})` },
		{ language: "py", code: `await paotui.element_set_value(ref="e0", value="denied")` },
	] : [
		{ language: "js", code: `await tool[${JSON.stringify(writeName)}]({ref:"e0",value:"denied"})` },
		{ language: "py", code: `await getattr(tool, ${JSON.stringify(writeName)})({"ref":"e0","value":"denied"})` },
		{ language: "js", code: `await sh(${JSON.stringify(`${writeName} --ref e0 --value denied`)})` },
	]) await refused(() => execute("eval", args), `${args.language} ${namespaceMode ? "MCP namespace" : "tool bridge"} dispatch blocks missing evidence`);

	child = spawn("powershell.exe", ["-NoProfile", "-STA", "-Command", fixture], { stdio: ["ignore", "ignore", "pipe"] });
	let fixtureErrors = ""; child.stderr.on("data", chunk => { fixtureErrors += chunk; });
	const listed = await okay("list_windows", { title, wait: 9000 });
	const win = JSON.parse(listed.content[0].text).find(window => window.title === title && window.pid === child.pid);
	assert.ok(win, fixtureErrors || "owned scratch window appears");
	const requireOwner = async () => {
		const windows = JSON.parse((await okay("list_windows", { title })).content[0].text);
		assert.ok(windows.some(window => window.id === win.id && window.pid === child.pid && window.title === title), "target remains the owned scratch window");
	};
	const fields = async () => JSON.parse((await okay("ax_find", { target: win.id, role: "textfield", limit: 10 })).details.rawContent[0].text);
	await requireOwner();
	let found = await fields();
	assert.equal(found.length, 2);
	const ref = found[0].ref;
	await okay("element_set_value", { ref, value: "native verified" });
	await refused(() => call("element_set_value", { ref, value: "must not repeat" }), "one observation permits only one input attempt");
	assert.equal((await fields()).find(field => field.ref === ref).value, "native verified");
	pass("fresh exact observation changes the native scratch field and reads back");
	for (const policy of ["deny", "prompt"]) {
		await fields();
		const context = { settings: Settings.isolated({ "tools.approval": { [writeName]: policy } }) };
		const result = await execute(writeName, { ref, value: "must need approval" }, context);
		assert.match(text(result), /denied|requires approval|blocked|not permitted/i);
		assert.equal((await fields()).find(field => field.ref === ref).value, "native verified");
		pass(`the real host retains the ${policy} approval policy`);
	}
	await okay("observe", { target: win.id });
	await okay("element_set_value", { ref, value: "observe verified" });
	assert.equal((await fields()).find(field => field.ref === ref).value, "observe verified");
	pass("observe accessibility content permits a matching native element action");
	await okay("observe", { target: win.id });
	revision = async () => { await mutate("change"); };
	await refused(() => call("element_set_value", { ref, value: "stale observe" }), "observe refuses a native field changed after inspection");
	revision = undefined;
	assert.equal((await fields()).find(field => field.ref === ref).value, "fixture changed 1");
	if (namespaceMode) {
		for (const language of ["js", "py"]) {
			const value = `${language} namespace verified`;
			const code = language === "js"
				? `await paotui.observe({target:${JSON.stringify(win.id)}}); await paotui.element_set_value({ref:${JSON.stringify(ref)},value:${JSON.stringify(value)}})`
				: `await paotui.observe(target=${JSON.stringify(win.id)})\nawait paotui.element_set_value(ref=${JSON.stringify(ref)}, value=${JSON.stringify(value)})`;
			const result = await execute("eval", { language, code });
			assert.ok(!result.isError && !result.details?.isError, text(result));
			assert.equal((await fields()).find(field => field.ref === ref).value, value);
			pass(`${language} production-default MCP namespace observe and native write read back`);
		}
	}
	if (process.env.PAOTUI_TEST_EVIDENCE_DIR) {
		await requireOwner();
		const proof = await okay("screenshot", { target: win.id });
		const image = proof.content.find(item => item.type === "image");
		assert.ok(image);
		mkdirSync(process.env.PAOTUI_TEST_EVIDENCE_DIR, { recursive: true });
		writeFileSync(path.join(process.env.PAOTUI_TEST_EVIDENCE_DIR, `owned-scratch-${namespaceMode ? "namespace" : "mounted"}.png`), Buffer.from(image.data, "base64"));
	}
	await refused(() => call("element_set_value", { ref: "e999999", value: "wrong ref" }), "wrong ref fails closed");
	await fields();
	revision = () => ({ input: { ref: "e999999", value: "rewritten", observation: lastReceipt.id } });
	await refused(() => call("element_set_value", { ref, value: "original" }), "server rejects a later extension target rewrite");
	revision = undefined;
	await fields();
	revision = async () => { await mutate("change"); };
	await refused(() => call("element_set_value", { ref, value: "stale" }), "native state changed after the host gate refuses delivery");
	revision = undefined;
	assert.equal((await fields()).find(field => field.ref === ref).value, "fixture changed 2");
	await fields();
	revision = async () => { await mutate("move"); };
	await refused(() => call("element_set_value", { ref, value: "moved" }), "native geometry changed after the host gate refuses delivery");
	revision = undefined;
	await requireOwner();
	const shot = await okay("screenshot", { target: win.id });
	assert.ok(shot.content.some(item => item.type === "image"), "capture is cropped to the owned scratch window");
	const previousFrame = shot.details.structuredContent.paotuiObservation;
	await okay("screenshot", { target: win.id });
	revision = event => ({ input: { ...event.input, observation: previousFrame.id } });
	await refused(() => call("click", { target: win.id, x: 50, y: 50, frame: "window" }), "a superseded screenshot frame refuses before native delivery");
	revision = undefined;
	const buttons = async () => JSON.parse((await okay("ax_find", { target: win.id, role: "button", title: "Click check", exact: true })).details.rawContent[0].text);
	const [button] = await buttons();
	assert.ok(button && Number.isFinite(button.x) && Number.isFinite(button.y));
	const current = JSON.parse((await okay("list_windows", { title })).content[0].text).find(window => window.id === win.id && window.pid === child.pid);
	assert.ok(current);
	const point = { target: win.id, frame: "window", x: Math.floor(button.x - current.x + button.width / 2),
		y: Math.floor(button.y - current.y + button.height / 2) };
	await okay("screenshot", { target: win.id });
	await okay("click", point);
	assert.ok((await fields()).some(field => field.value === "clicked 1"));
	pass("fresh full-frame pixel evidence delivers one native button click");
	await buttons();
	await okay("click", point);
	assert.ok((await fields()).some(field => field.value === "clicked 2"));
	pass("fresh accessibility evidence verifies the intended native coordinate hit");
	await fields();
	await okay("reset_session", {});
	await refused(() => call("element_set_value", { ref, value: "old generation" }), "reset invalidates native generation and host evidence");
	await requireOwner();
	pass("native observations preserve fail-closed target, UI, geometry, frame and generation checks");
} catch (error) {
	console.error(error);
	throw error;
} finally {
	if (child?.pid && child.exitCode === null) {
		const closed = new Promise(resolve => child.once("close", resolve)); child.kill();
		await Promise.race([closed, pause(5000).then(() => { throw new Error("owned fixture did not close"); })]);
	}
	if (manager && child?.pid) {
		const tool = session?.getToolForEvalBridge(manager.getTools().find(tool => tool.mcpToolName === "list_windows")?.name ?? "");
		if (tool) {
			const result = await tool.execute(`verification-cleanup-${++callId}`, { title });
			assert.equal(JSON.parse(result.content[0].text).filter(window => window.pid === child.pid && window.title === title).length, 0);
			pass("owned scratch window and process are closed");
		}
	}
	console.log("# closing real host session");
	await disposeAllVmContexts();
	await disposeAllKernelSessions();
	await session?.dispose({ mnemopiConsolidateTimeoutMs: 1000, drainTimeoutMs: 1000 });
	console.log("# closing owned MCP connection");
	await manager?.disconnectAll();
	AgentStorage.close();
	process.chdir(root);
}
process.exit(0);
