import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const checkout = path.resolve(process.env.PAOTUI_TEST_BUNDLE || fileURLToPath(new URL("../", import.meta.url)));
const { editConfig, readConfig } = await import(pathToFileURL(path.join(checkout, "installer/config-text.mjs")));
const { configRoots } = await import(pathToFileURL(path.join(checkout, "installer/hosts.mjs")));
const { run } = await import(pathToFileURL(path.join(checkout, "installer/install.mjs")));
const read = file => readFileSync(file, "utf8");
const write = (file, text) => {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
};
const parse = (file, format = "json") => {
	const value = readConfig(format, read(file));
	return format === "json" ? JSON.parse(JSON.stringify(value)) : value;
};
const win = text => text.replaceAll("\n", "\r\n");

function scratch(t, withClaude = true) {
	const temp = mkdtempSync(path.join(os.tmpdir(), "paotui installer "));
	t.after(() => rmSync(temp, { recursive: true, force: true }));
	const home = path.join(temp, "Scratch Home");
	const env = {
		HOME: home, USERPROFILE: home,
		APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"),
		GEMINI_CLI_HOME: home, AGY_CONFIG_DIR: path.join(home, ".gemini", "config"),
		CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex"),
		PI_CONFIG_DIR: ".omp", PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
		XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, "Share"), XDG_CACHE_HOME: path.join(home, "Cache"),
		OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"), HERMES_HOME: path.join(home, "Hermes"),
		TEMP: temp, TMP: temp, PATH: path.join(temp, "bin"), PATHEXT: ".EXE;.CMD",
		npm_config_offline: "true",
	};
	const inventory = path.join(temp, "plugin inventory.json");
	if (withClaude) write(path.join(env.PATH, "claude.cmd"), win([
		"@echo off",
		'if not "%*"=="plugin list --json" exit /b 1',
		`if exist "${inventory}" (type "${inventory}") else (echo [])`,
		"",
	].join("\n")));
	const root = path.join(env.LOCALAPPDATA, "paotui");
	const launcher = path.join(root, "launch.mjs");
	const configs = configRoots(env, home);
	const invoke = (args, source, cwd = temp) => {
		const output = [];
		run(args, { env, source, cwd, log: line => output.push(line) });
		return output;
	};
	return { temp, env, root, launcher, configs, invoke, inventory };
}

function fixtureConfigs(configs) {
	const { claude, agy, codex, omp, opencode, hermes } = configs;
	return new Map([
		[path.join(claude.dir, "settings.json"), '{"enabledPlugins":{"review@local":true}}\n'],
		[claude.file, '{"mcpServers":{"review":{"command":"keep"}}}\n'],
		[agy.file, '{"mcpServers":{"review":{"command":"keep"}}}\n'],
		[path.join(agy.dir, "plugins", "paotui", "plugin.json"), '{"name":"paotui","version":"0.1.0","disabled":true}\n'],
		[codex.file, win('# Codex fixture\nmodel = "old-model" # preserve this line\n\n[mcp_servers.paotui]\nurl = "http://127.0.0.1:9" # old endpoint\n\n[plugins."computer-use@openai-bundled"]\nenabled = true # keep toggle comment\n\n[plugins."unified-computer-use@openai-bundled"]\nenabled = false\n')],
		[omp.file, '{"mcpServers":{"paotui":{"type":"http","url":"http://127.0.0.1:9","headers":{"X-Fixture":"old-remote"},"timeout":44000}},"disabledServers":["keep"]}\n'],
		[path.join(omp.dir, "config.yml"), win('# OMP settings\ncomputer:\n    enabled: true  # preserve toggle indent\n    maxWidth: 1200\n')],
		[opencode.file, '{\n\t// Keep OpenCode comments and tabs.\n\t"model":"old-model",\n\t"mcp": {"servers": {"paotui":{"type":"remote","url":"http://127.0.0.1:9","oauth":false,"timeout":{"catalog":45000}}}},\n}\n'],
		[hermes.file, win('# Hermes settings\nagent:\n  disabled_toolsets: ["image_gen"] # keep flow style\nplugins:\n  enabled: ["other"]\n  disabled: ["paotui", "later"]\nmcp_servers:\n  paotui:\n    url: "http://127.0.0.1:9" # old endpoint\n')],
	]);
}

function serverCommands(configs) {
	const { claude, agy, codex, omp, opencode, hermes } = configs;
	const claudeServer = parse(path.join(claude.dir, "skills", "paotui", ".claude-plugin", "plugin.json")).mcpServers.paotui;
	const agyServer = parse(path.join(agy.dir, "plugins", "paotui", "mcp_config.json")).mcpServers.paotui;
	const open = parse(opencode.file).mcp.servers.paotui.command;
	return [claudeServer, agyServer, parse(codex.file, "toml").mcp_servers.paotui, parse(omp.file).mcpServers.paotui,
		{ command: open[0], args: open.slice(1) }, parse(hermes.file, "yaml").mcp_servers.paotui].map(server => [server.command, ...server.args]);
}

const initialise = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "installer-test", version: "1" } } };

function probeServer(command, args, env, ...requests) {
	const child = spawnSync(command, args, {
		env: { ...env, SystemRoot: process.env.SystemRoot, CLAUDE_PLUGIN_DATA: path.join(env.HOME, "host data") },
		input: [initialise, ...requests].map(JSON.stringify).join("\n") + "\n",
		encoding: "utf8", timeout: 10000, windowsHide: true,
	});
	assert.ifError(child.error);
	assert.equal(child.status, 0, child.stderr);
	return child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
}

function probeVersion(launcher, env) {
	return probeServer(process.execPath, [launcher], env)[0].result.serverInfo.version;
}

function probeClaudeSettings(manifest, settings, env) {
	const { userConfig, mcpServers: { paotui: server } } = parse(manifest);
	const options = parse(settings).pluginConfigs?.["paotui@skills-dir"]?.options;
	const resolved = Object.fromEntries(Object.entries(server.env ?? {}).map(([name, value]) => [
		name, value.replace(/\$\{user_config\.([^}]+)\}|\$\{(\w+)(?::-([^}]*))?\}/g,
			(placeholder, key, inherited, fallback) => key ? String(options?.[key] ?? userConfig?.[key]?.default ?? placeholder) : env[inherited] || fallback || placeholder),
	]));
	const replies = probeServer(server.command, server.args, { ...env, ...resolved },
		{ jsonrpc: "2.0", method: "notifications/initialized" },
		{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "capabilities", arguments: {} } });
	return JSON.parse(replies.find(reply => reply.id === 2).result.content[0].text).settings;
}

function registerClaudeMarketplace(dir, manifest) {
	const registry = path.join(dir, "plugins", "installed_plugins.json");
	const cache = path.join(dir, "plugins", "cache", "paotui", "paotui", "0.11.1");
	const file = path.join(cache, ".claude-plugin", "plugin.json");
	write(file, manifest);
	write(registry, JSON.stringify({ version: 2, plugins: { "paotui@paotui": [{ scope: "user", installPath: cache }] } }));
	return file;
}

function newerSource(temp, version) {
	const source = path.join(temp, "New Release");
	for (const name of ["server", "rules", "installer", "package.json", "plugin.json", ".claude-plugin"]) {
		cpSync(path.join(checkout, name), path.join(source, name), { recursive: true });
	}
	for (const name of ["package.json", "plugin.json", ".claude-plugin/plugin.json"]) {
		const file = path.join(source, name);
		write(file, JSON.stringify({ ...JSON.parse(read(file)), version }));
	}
	return source;
}

test("shared installer wires six hosts, upgrades one launcher and restores only managed edits", t => {
	const { temp, env, root, launcher, configs, invoke } = scratch(t);
	const { claude, agy, codex, omp, opencode, hermes } = configs;
	const originals = fixtureConfigs(configs);
	for (const [file, text] of originals) write(file, text);

	const output = invoke(["install", "--all", "--exclusive"]);
	const command = [process.execPath, launcher];
	assert.deepEqual(serverCommands(configs), Array.from({ length: 6 }, () => command));
	assert.deepEqual(JSON.parse(read(claude.file)).mcpServers, { review: { command: "keep" } });
	assert.deepEqual(JSON.parse(read(agy.file)).mcpServers, { review: { command: "keep" } });
	assert.deepEqual(parse(path.join(claude.dir, "settings.json")).enabledPlugins, { "review@local": true, "paotui@skills-dir": true });
	assert.equal(parse(path.join(agy.dir, "plugins", "paotui", "plugin.json")).disabled, true);
	const codexConfig = parse(codex.file, "toml");
	assert.equal(codexConfig.mcp_servers.paotui.url, undefined);
	assert.equal(codexConfig.plugins["paotui@paotui-local"].enabled, true);
	assert.equal(codexConfig.plugins["computer-use@openai-bundled"].enabled, false);
	assert.equal(codexConfig.plugins["unified-computer-use@openai-bundled"].enabled, false);
	assert.match(read(codex.file), /enabled = false # keep toggle comment\r\n/);
	assert.match(read(codex.file), /model = "old-model" # preserve this line\r\n/);
	const ompSettings = path.join(omp.dir, "config.yml");
	assert.equal(parse(ompSettings, "yaml").computer.enabled, false);
	assert.match(read(ompSettings), /\r\n {4}enabled: false  # preserve toggle indent\r\n/);
	assert.deepEqual(parse(omp.file).disabledServers, ["keep"]);
	const ompServer = parse(omp.file).mcpServers.paotui;
	assert.deepEqual(ompServer, { type: "stdio", command: process.execPath, args: [launcher], timeout: 44000 });
	assert.deepEqual(parse(opencode.file).plugins, [pathToFileURL(path.join(root, "packages", "opencode", "paotui")).href]);
	assert.deepEqual(parse(opencode.file).mcp.servers.paotui, { type: "local", command, timeout: { catalog: 45000 } });
	assert.match(read(opencode.file), /\t\/\/ Keep OpenCode comments and tabs\.\n\t"model":"old-model",/);
	const hermesConfig = parse(hermes.file, "yaml");
	assert.equal(hermesConfig.mcp_servers.paotui.url, undefined);
	assert.deepEqual(hermesConfig.plugins, { enabled: ["other"], disabled: ["paotui", "later"] });
	assert.deepEqual(hermesConfig.agent.disabled_toolsets, ["image_gen", "computer_use"]);
	assert.match(read(hermes.file), /\["image_gen", "computer_use"\] # keep flow style\r\n/);
	for (const message of ["Disabled: computer-use@openai-bundled", "Already disabled: unified-computer-use@openai-bundled", "Disabled: computer.enabled", "Disabled: computer_use (all platforms)"]) {
		assert.ok(output.includes(`  ${message}`));
	}
	const backups = output.filter(line => line.startsWith("Backup: ")).flatMap(line => {
		const dir = line.slice("Backup: ".length);
		assert.match(path.basename(path.dirname(dir)), /^\d{4}-\d\d-\d\dT/);
		return readdirSync(dir).map(file => read(path.join(dir, file)));
	});
	for (const [file, text] of originals) {
		if (file !== claude.file && file !== agy.file) assert.ok(backups.includes(text));
	}
	const reinstall = invoke(["install", "--all", "--exclusive"]);
	assert.equal(reinstall.filter(line => line.endsWith(": already configured")).length, 6, reinstall.join("\n"));
	assert.ok(!reinstall.some(line => line.startsWith("Backup:")));

	const version = JSON.parse(read(path.join(checkout, "package.json"))).version;
	assert.equal(probeVersion(launcher, env), version);
	const native = readdirSync(path.join(root, "native"));
	assert.equal(native.length, 1);
	const replacement = "99.0.0";
	invoke(["install", "codex"], newerSource(temp, replacement));
	assert.equal(probeVersion(launcher, env), replacement);
	assert.deepEqual(readdirSync(path.join(root, "native")), native);
	assert.deepEqual(serverCommands(configs), Array.from({ length: 6 }, () => command));

	write(opencode.file, read(opencode.file).replace('"old-model"', '"new-model"'));
	write(hermes.file, `${read(hermes.file)}# Local note added after installation.\r\n`);
	for (const host of Object.keys(configs)) {
		assert.match(invoke(["uninstall", host])[0], /uninstalled; restored managed edits/);
		assert.match(invoke(["uninstall", host])[0], /no managed installation found/);
	}
	for (const [file, original] of originals) {
		const expected = file === opencode.file ? original.replace('"old-model"', '"new-model"')
			: file === hermes.file ? `${original}# Local note added after installation.\r\n` : original;
		assert.equal(read(file), expected, file);
	}
	assert.ok(!existsSync(path.join(claude.dir, "skills", "paotui", ".claude-plugin", "plugin.json")));
	assert.ok(!existsSync(path.join(omp.plugins, "node_modules", "paotui", "package.json")));
	assert.ok(existsSync(launcher), "uninstall must not remove the shared installation");
});

test("installer detects Windows command aliases and leaves unselected hosts alone", t => {
	const { env, configs, invoke } = scratch(t, false);
	write(path.join(env.PATH, "opencode2.cmd"), "@exit /b 0\n");
	assert.match(invoke(["install"])[0], /^opencode: installed/);
	assert.ok(existsSync(configs.opencode.file));
	for (const [host, config] of Object.entries(configs)) if (host !== "opencode") assert.ok(!existsSync(config.dir));
});

test("A Claude configuration without the CLI is not detected or changed", t => {
	const { root, configs, invoke } = scratch(t, false);
	const settings = path.join(configs.claude.dir, "settings.json");
	const original = '{"language":"French"}\n';
	write(settings, original);
	assert.deepEqual(invoke(["install", "claude"]), ["claude: not detected (Claude CLI not found on PATH)"]);
	assert.throws(() => invoke(["install", "--all"]), /No supported hosts detected/);
	assert.equal(read(settings), original);
	assert.ok(!existsSync(root));
	assert.match(invoke(["install", "claude", "hermes"])[1], /^hermes: installed/);
	assert.equal(read(settings), original);
});

test("Claude refuses the direct legacy policy reproducer before changing any host", t => {
	const { configs, root, invoke, temp } = scratch(t);
	const { file, dir } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const policy = '{"permissions":{"allow":["mcp__paotui__capabilities"]},"language":"French"}\n';
	const original = win(JSON.stringify({ mcpServers: {
		paotui: { command: process.execPath, args: [path.join(temp, "previous release", "server", "index.mjs")], env: {
			PAOTUI_TAKEOVER: "refuse", PAOTUI_MAX_WIDTH: "777",
			PAOTUI_CLAUDE_OPTION_TAKEOVER: "prefer", PAOTUI_CLAUDE_OPTION_MAX_WIDTH: "999",
		} },
		sibling: { command: "keep" },
	} }, null, 2) + "\n");
	write(file, original);
	write(settings, policy);
	assert.throws(() => invoke(["install", "omp", "claude"]), error =>
		error.message.includes(file) && error.message.includes("claude mcp remove paotui -s user") &&
		error.message.includes("rerun install"));
	assert.equal(read(file), original);
	assert.equal(read(settings), policy);
	assert.ok(!existsSync(root));
	assert.ok(!existsSync(configs.omp.dir));
});

for (const scope of ["local", "project", "known project", "known ancestor", "inline", "alternate skills", "plugin identity",
	"plugin-local", "flat plugin-local", "string reference", "array reference", "native"]) {
	test(`Claude refuses a foreign ${scope} registration without writing`, t => {
		const { configs, root, invoke, temp, inventory } = scratch(t);
		const { dir, file } = configs.claude;
		const skills = path.join(dir, "skills");
		const plugin = path.join(skills, scope === "alternate skills" ? "zz-desktop" : "review-plugin");
		const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
		const settings = path.join(dir, "settings.json");
		const project = path.join(temp, "Test Project");
		const known = scope === "known project" || scope === "known ancestor";
		const nested = path.join(project, "nested");
		const cwd = known ? temp : nested;
		mkdirSync(nested, { recursive: true });
		const mcpServers = { paotui: { type: "http", url: "http://127.0.0.1:9/mcp" }, sibling: { command: "keep" } };
		const files = new Map([[settings, '{"enabledPlugins":{"paotui@paotui":false,"paotui@skills-dir":false}}\n']]);
		const record = (file, value) => files.set(file, win(JSON.stringify(value, null, 2) + "\n"));
		let source, remedy = `move "${plugin}" outside "${skills}"`;
		switch (scope) {
			case "local":
				source = file;
				record(source, { projects: { [project]: { mcpServers, disabledMcpServers: ["paotui"] } } });
				remedy = "claude mcp remove paotui -s local";
				break;
			case "project":
			case "known project":
			case "known ancestor":
				source = path.join(project, ".mcp.json");
				if (known) record(file, { projects: { [scope === "known ancestor" ? nested : project]: {}, [path.join(temp, "stale")]: {} } });
				record(source, { mcpServers });
				remedy = `from "${project}", run claude mcp remove paotui -s project`;
				break;
			case "inline":
			case "alternate skills":
			case "plugin identity":
				source = manifest;
				record(source, { name: "paotui", ...(scope !== "plugin identity" && { mcpServers }) });
				break;
			case "plugin-local":
			case "flat plugin-local":
				source = path.join(plugin, ".mcp.json");
				record(source, scope === "plugin-local" ? { mcpServers } : mcpServers);
				record(manifest, { name: "review-plugin", version: "1.0.0" });
				break;
			case "string reference":
			case "array reference": {
				source = path.join(plugin, "local-servers.json");
				const reference = "./local-servers.json";
				record(manifest, { name: "paotui", mcpServers: scope === "string reference" ? reference : [{ unrelated: { command: "keep" } }, reference] });
				remedy += " to remove the active manifest reference and its server together";
				record(source, { mcpServers });
				break;
			}
			case "native": {
				const native = registerClaudeMarketplace(dir, read(path.join(checkout, ".claude-plugin", "plugin.json")));
				source = path.join(dir, "plugins", "installed_plugins.json");
				files.set(source, read(source));
				files.set(native, read(native));
				write(inventory, JSON.stringify([{ id: "paotui@paotui", scope: "user", enabled: false, installPath: path.dirname(path.dirname(native)) }]));
				remedy = 'claude plugin uninstall "paotui@paotui" --scope user';
				break;
			}
		}
		for (const [file, text] of files) write(file, text);
		assert.throws(() => invoke(["install", "claude"], undefined, cwd), error =>
			error.message.includes(source) && error.message.includes(remedy) &&
			error.message.includes("rerun install"));
		for (const [file, text] of files) assert.equal(read(file), text, file);
		assert.ok(!existsSync(root));
		if (scope === "alternate skills" || scope === "plugin identity" || scope.endsWith(" reference")) {
			const saved = path.join(temp, "saved plugin");
			renameSync(plugin, saved);
			for (const [file, text] of files) {
				if (file.startsWith(plugin + path.sep)) assert.equal(read(path.join(saved, path.relative(plugin, file))), text);
			}
			assert.match(invoke(["install", "claude"], undefined, cwd)[0], /^claude: installed/);
		}
	});
}

test("Claude ignores an ordinary skill's MCP example until the directory has a plugin manifest", t => {
	const { configs, root, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const ordinary = path.join(skills, "ordinary-skill");
	const example = path.join(ordinary, ".mcp.json");
	const skill = path.join(ordinary, "SKILL.md");
	const manifest = path.join(ordinary, ".claude-plugin", "plugin.json");
	const original = '{"mcpServers":{"paotui":{"command":"example"},"sibling":{"command":"keep"}}}\n';
	const load = "---\nname: ordinary-skill\ndescription: An ordinary skill.\n---\nUse this example.\n";
	write(example, original);
	write(skill, load);

	const install = ["install", "--all"];
	assert.match(invoke(install)[0], /^claude: installed/);
	invoke(["uninstall", "claude"]);
	const installedTree = readdirSync(root, { recursive: true }).sort();
	const plugin = '{"name":"ordinary-skill","version":"1.0.0"}\n';
	write(manifest, plugin);
	assert.throws(() => invoke(install), error =>
		error.message.includes(example) && error.message.includes(`move "${ordinary}" outside "${skills}"`));
	assert.equal(read(example), original);
	assert.equal(read(skill), load);
	assert.equal(read(manifest), plugin);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), installedTree);
});

for (const name of ["paotui", "Paotui"]) test(`Claude will not activate an unowned ${name} skills destination`, t => {
	const { configs, root, temp, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const plugin = path.join(skills, name);
	const skill = path.join(plugin, "SKILL.md");
	const example = path.join(plugin, ".mcp.json");
	write(skill, "---\nname: paotui\ndescription: User guidance.\n---\nKeep this skill.\n");
	if (name === "paotui") write(example, '{"mcpServers":{"example":{"command":"example"}}}\n');
	const files = readdirSync(plugin).sort();
	const before = files.map(name => {
		const file = path.join(plugin, name);
		return [read(file), statSync(file, { bigint: true }).mtimeNs];
	});
	const install = ["install", "--all"];
	assert.throws(() => invoke(install), error =>
		error.message.includes("Claude skills destination not created by the installer") &&
		error.message.includes(`move "${plugin}" outside "${skills}", then rerun install`));
	assert.deepEqual(readdirSync(plugin).sort(), files);
	assert.deepEqual(files.map(name => {
		const file = path.join(plugin, name);
		return [read(file), statSync(file, { bigint: true }).mtimeNs];
	}), before);
	assert.ok(!existsSync(root));

	const saved = path.join(temp, "saved skill");
	renameSync(plugin, saved);
	assert.match(invoke(install)[0], /^claude: installed/);
	assert.deepEqual(readdirSync(saved).sort(), files);
	assert.deepEqual(files.map(name => read(path.join(saved, name))), before.map(([text]) => text));
});

for (const reference of ["string", "array"]) test(`Claude names the ${reference} reference in an occupied destination`, t => {
	const { configs, root, temp, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const plugin = path.join(skills, "paotui");
	const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
	const source = path.join(plugin, "local-servers.json");
	const definition = "./local-servers.json";
	const configsBefore = new Map([
		[manifest, JSON.stringify({ name: "occupied-plugin", mcpServers: reference === "string" ? definition : [{ sibling: { command: "keep" } }, definition] })],
		[source, '{"mcpServers":{"example":{"command":"keep"}}}\n'],
	]);
	for (const [file, text] of configsBefore) write(file, text);
	const install = ["install", "--all"];
	const move = `move "${plugin}" outside "${skills}"`;
	assert.throws(() => invoke(install), error =>
		error.message.includes(`"${source}" (referenced by "${manifest}")`) &&
		error.message.includes(`${move}, then rerun install`) &&
		error.message.indexOf(move) === error.message.lastIndexOf(move));
	for (const [file, text] of configsBefore) assert.equal(read(file), text);
	assert.ok(!existsSync(root));

	const saved = path.join(temp, "saved plugin");
	renameSync(plugin, saved);
	assert.match(invoke(install)[0], /^claude: installed/);
	for (const [file, text] of configsBefore) assert.equal(read(path.join(saved, path.relative(plugin, file))), text);
});

test("Claude reinstalls and uninstalls its own directory after a case-only rename", t => {
	const { configs, root, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const plugin = path.join(skills, "paotui");
	const renamed = path.join(skills, "Paotui");
	const intermediate = path.join(skills, "staging");
	const sibling = path.join(skills, "keep", "SKILL.md");
	write(sibling, "Unmanaged skill.\n");
	const install = ["install", "claude"];
	invoke(install);
	renameSync(plugin, intermediate);
	renameSync(intermediate, renamed);
	assert.deepEqual(readdirSync(skills).sort(), ["Paotui", "keep"]);
	const installed = readdirSync(root, { recursive: true }).sort();
	const output = invoke(install);
	assert.equal(output[0], "claude: already configured");
	assert.ok(!output.some(line => line.startsWith("Backup:")));
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), installed);
	assert.match(invoke(["uninstall", "claude"])[0], /uninstalled; restored managed edits/);
	assert.deepEqual(readdirSync(skills), ["keep"]);
	assert.equal(read(sibling), "Unmanaged skill.\n");
	assert.match(invoke(["uninstall", "claude"])[0], /no managed installation found/);
	assert.match(invoke(install)[0], /^claude: installed/);
});

test("Claude owns the destination it recreates after a managed directory moves", t => {
	const { configs, root, temp, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const plugin = path.join(skills, "paotui");
	const saved = path.join(temp, "saved owned plugin");
	const relativeManifest = path.join(".claude-plugin", "plugin.json");
	const install = ["install", "--all"];
	invoke(install);
	const original = read(path.join(plugin, relativeManifest));
	renameSync(plugin, saved);

	assert.match(invoke(install)[0], /^claude: installed/);
	const tree = readdirSync(root, { recursive: true }).sort();
	const repeat = invoke(install);
	assert.equal(repeat[0], "claude: already configured");
	assert.ok(!repeat.some(line => line.startsWith("Backup:")));
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), tree);
	assert.match(invoke(["uninstall", "claude"])[0], /uninstalled; restored managed edits/);
	assert.ok(!existsSync(plugin));
	assert.equal(read(path.join(saved, relativeManifest)), original);
	assert.match(invoke(["uninstall", "claude"])[0], /no managed installation found/);
});

test("Claude will not reuse directory ownership for a replacement at the same path", t => {
	const { configs, root, temp, invoke } = scratch(t);
	const skills = path.join(configs.claude.dir, "skills");
	const plugin = path.join(skills, "paotui");
	const saved = path.join(temp, "saved owned plugin");
	const install = ["install", "claude"];
	const manifest = path.join(".claude-plugin", "plugin.json");
	invoke(install);
	const installed = read(path.join(plugin, manifest));
	renameSync(plugin, saved);
	const example = path.join(plugin, ".mcp.json");
	const original = '{"mcpServers":{"example":{"command":"example"}}}\n';
	write(example, original);
	const tree = readdirSync(root, { recursive: true }).sort();
	assert.throws(() => invoke(install), error =>
		error.message.includes(`move "${plugin}" outside "${skills}", then rerun install`));
	assert.match(invoke(["uninstall", "claude"])[0], /no managed installation found/);
	assert.deepEqual(readdirSync(plugin), [".mcp.json"]);
	assert.equal(read(example), original);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), tree);
	renameSync(plugin, path.join(temp, "saved replacement"));
	assert.match(invoke(install)[0], /^claude: installed/);
	assert.equal(invoke(install)[0], "claude: already configured");
	assert.match(invoke(["uninstall", "claude"])[0], /uninstalled; restored managed edits/);
	assert.ok(!existsSync(plugin));
	assert.equal(read(path.join(saved, manifest)), installed);
});

test("Claude gives one complete recovery for simultaneous direct and plugin registrations", t => {
	const { configs, root, temp, invoke } = scratch(t);
	const { file, dir } = configs.claude;
	const skills = path.join(dir, "skills");
	const plugin = path.join(skills, "zz-desktop");
	const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
	const reference = path.join(plugin, "local-servers.json");
	const direct = '{"mcpServers":{"paotui":{"command":"direct"},"sibling":{"command":"keep"}}}\n';
	const config = '{"name":"paotui","mcpServers":[{"paotui":{"command":"inline"}},"./local-servers.json"]}\n';
	const separate = '{"mcpServers":{"paotui":{"command":"referenced"},"review":{"command":"keep"}}}\n';
	write(file, direct);
	write(manifest, config);
	write(reference, separate);
	const install = ["install", "--all"];
	const move = `move "${plugin}" outside "${skills}"`;
	assert.throws(() => invoke(install), error => {
		for (const detail of [file, manifest, reference, "complete all of these removals", "claude mcp remove paotui -s user", move, "rerun install"])
			assert.ok(error.message.includes(detail), error.message);
		assert.equal(error.message.indexOf(move), error.message.lastIndexOf(move));
		return true;
	});
	assert.equal(read(file), direct);
	assert.equal(read(manifest), config);
	assert.equal(read(reference), separate);
	assert.ok(!existsSync(root));

	write(file, editConfig("json", direct, [[["mcpServers", "paotui"], undefined, "delete"]]));
	const saved = path.join(temp, "saved plugin");
	renameSync(plugin, saved);
	assert.match(invoke(install)[0], /^claude: installed/);
	assert.deepEqual(parse(file).mcpServers, { sibling: { command: "keep" } });
	assert.equal(read(path.join(saved, "local-servers.json")), separate);
});

test("Claude keeps a disabled skills preference and its options during owned install and upgrade", t => {
	const { configs, env, invoke, temp } = scratch(t);
	const { dir } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	const id = "paotui@skills-dir";
	const policy = win(JSON.stringify({
		enabledPlugins: { [id]: false, "unrelated@local": true },
		permissions: { deny: ["mcp__plugin_paotui_paotui__click"] },
		pluginConfigs: { [id]: { options: { takeover: "refuse", max_width: 777 } } },
	}, null, 2) + "\n");
	write(settings, policy);
	invoke(["install", "claude"]);
	assert.equal(read(settings), policy);
	invoke(["install", "claude"], newerSource(temp, "99.0.0"));
	assert.equal(parse(manifest).version, "99.0.0");
	assert.equal(read(settings), policy);
	const { takeover, max_width } = probeClaudeSettings(manifest, settings, env);
	assert.deepEqual([takeover, max_width], ["refuse", 777]);
	invoke(["uninstall", "claude"]);
	assert.ok(!existsSync(manifest));
	assert.equal(read(settings), policy);
});

for (const prefix of ["PAOTUI", "COMPUTER"]) test(`Claude preserves inherited ${prefix} settings until an option overrides them`, t => {
	const { configs, env, invoke } = scratch(t);
	const { dir } = configs.claude;
	const id = "paotui@skills-dir";
	const settings = path.join(dir, "settings.json");
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	write(path.join(dir, "plugins", "data", "paotui-skills-dir", "settings.json"),
		'{"takeover":"fallback","max_width":888,"max_height":701,"image_max_edge":660}\n');
	const save = options => write(settings, JSON.stringify({
		enabledPlugins: { [id]: true }, pluginConfigs: options && { [id]: { options } },
	}));
	const inherited = { ...env, [`${prefix}_TAKEOVER`]: "refuse", [`${prefix}_MAX_WIDTH`]: "777" };
	const check = (expected, launchEnv = inherited) => {
		const { takeover, max_width, max_height, image_max_edge } = probeClaudeSettings(manifest, settings, launchEnv);
		assert.deepEqual([takeover, max_width, max_height, image_max_edge], expected);
	};
	save();
	invoke(["install", "claude"]);
	check(["refuse", 777, 701, 660]);
	save({ takeover: "prefer", max_width: 999, max_height: 801, image_max_edge: 0 });
	check(["prefer", 999, 801, 0]);
	save({ takeover: "saved", max_width: -1, max_height: -1, image_max_edge: -1 });
	check(["refuse", 777, 701, 660]);
	check(["fallback", 888, 701, 660], env);
});

for (const prefix of ["PAOTUI", "COMPUTER"]) test(`Claude keeps later ${prefix} overrides in its own registration until uninstall`, t => {
	const { configs, env, invoke, temp } = scratch(t);
	const { dir } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	const options = '{"enabledPlugins":{"paotui@skills-dir":true},"pluginConfigs":{"paotui@skills-dir":{"options":{"takeover":"prefer","max_width":999}}}}\n';
	write(settings, options);
	invoke(["install", "claude"]);
	const check = expected => {
		const live = probeClaudeSettings(manifest, settings, { ...env, PAOTUI_TAKEOVER: "fallback", PAOTUI_MAX_WIDTH: "888" });
		assert.deepEqual([live.takeover, live.max_width, live.call_timeout_ms, live.ax_timeout_ms, live.install_timeout_ms], expected);
	};
	check(["prefer", 999, 120000, 30000, 600000]);
	const overrides = { TAKEOVER: "refuse", MAX_WIDTH: "705", CALL_TIMEOUT_MS: "91000", AX_TIMEOUT_MS: "9200", INSTALL_TIMEOUT_MS: "93000" };
	const keys = Object.keys(overrides).map(key => ["mcpServers", "paotui", "env", `${prefix}_${key}`]);
	write(manifest, editConfig("json", read(manifest), Object.values(overrides).map((value, i) => [keys[i], value])));
	const overridden = ["refuse", 705, 91000, 9200, 93000];
	check(overridden);
	assert.equal(invoke(["install", "claude"])[0], "claude: already configured");
	check(overridden);
	const upgrade = newerSource(temp, "99.0.0");
	invoke(["install", "claude"], upgrade);
	assert.equal(parse(manifest).version, "99.0.0");
	check(overridden);
	write(manifest, editConfig("json", read(manifest), keys.map(key => [key, undefined, "delete"])));
	invoke(["install", "claude"], upgrade);
	check(["prefer", 999, 120000, 30000, 600000]);
	invoke(["uninstall", "claude"]);
	assert.ok(!existsSync(manifest));
	assert.equal(read(settings), options);
});


test("Claude uninstalls fresh reset options without creating a rollback destination", t => {
	const { configs, root, invoke } = scratch(t);
	const { dir } = configs.claude;
	const skills = "paotui@skills-dir";
	const settings = path.join(dir, "settings.json");
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	invoke(["install", "claude"]);
	write(settings, editConfig("json", read(settings), [[["pluginConfigs", skills, "options"], { takeover: "saved", max_width: -1 }]]));
	invoke(["uninstall", "claude"]);
	assert.ok(!existsSync(manifest));
	assert.equal(parse(settings).enabledPlugins?.[skills], undefined);
	assert.deepEqual(readdirSync(path.join(root, "hosts"), { recursive: true }), []);
});

for (const [label, upgrade, comment] of [
	["removes its empty reformatted manifest", false, ""],
	["removes its reformatted manifest after upgrade", true, ""],
	["protects a later manifest comment", false, "// Keep the later manifest comment.\r\n"],
]) {
	test(`Claude uninstall ${label}`, t => {
		const { configs, root, invoke, temp } = scratch(t);
		const { dir } = configs.claude;
		const settings = path.join(dir, "settings.json");
		const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
		const policy = '{"language":"French","permissions":{"allow":["mcp__plugin_paotui_paotui__capabilities"]}}\n';
		write(settings, policy);
		invoke(["install", "claude"]);
		const plugin = parse(manifest);
		plugin.mcpServers.paotui.env.COMPUTER_TAKEOVER = "refuse";
		const changed = comment + win(JSON.stringify(plugin, null, 4) + "\n");
		write(manifest, changed);
		if (upgrade) {
			invoke(["install", "claude"], newerSource(temp, "99.0.0"));
			assert.equal(parse(manifest).version, "99.0.0");
		}
		if (comment) {
			const before = read(settings);
			assert.throws(() => invoke(["uninstall", "claude"]), /move those edits to unmanaged Claude configuration and rerun uninstall/);
			assert.equal(read(manifest), changed);
			assert.equal(read(settings), before);
			write(manifest, changed.slice(comment.length));
		}
		invoke(["uninstall", "claude"]);
		assert.ok(!existsSync(manifest));
		assert.equal(read(settings), policy);
		assert.deepEqual(readdirSync(path.join(root, "hosts")), []);
	});
}

test("Claude uninstall keeps foreign registration records and removes only its own files", t => {
	const { configs, env, root, invoke } = scratch(t);
	const { dir, file } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const plugin = path.join(dir, "skills", "paotui");
	invoke(["install", "claude"]);
	const hosts = path.join(root, "hosts");
	const state = path.join(hosts, readdirSync(hosts).find(name => name.startsWith("claude-")));
	const prior = JSON.parse(read(state));
	const before = '{"mcpServers":{"paotui":{"command":"previous","env":{"PAOTUI_TAKEOVER":"prefer"}}}}\n';
	const after = '{"mcpServers":{"paotui":{"command":"foreign","env":{"PAOTUI_TAKEOVER":"refuse"}},"other":{"command":"keep"}}}\n';
	const foreign = [file, { format: "json", before, after, backup: "retained-backup" }];
	write(state, JSON.stringify([...prior, foreign]));
	write(file, after);
	write(settings, win(JSON.stringify(parse(settings), null, 4) + "\n"));
	rmSync(path.join(env.PATH, "claude.cmd"));

	assert.match(invoke(["uninstall", "claude"])[0], /uninstalled; restored managed edits/);
	assert.equal(read(file), after);
	assert.deepEqual(JSON.parse(read(state)), [foreign]);
	for (const managed of [settings, path.join(plugin, ".claude-plugin", "plugin.json"), path.join(plugin, "skills", "paotui", "SKILL.md"),
		path.join(dir, "rules", "paotui.md")]) assert.ok(!existsSync(managed), managed);
	assert.match(invoke(["uninstall", "claude"])[0], /no managed installation found/);
	assert.deepEqual(JSON.parse(read(state)), [foreign]);
	assert.equal(read(file), after);
});

test("Claude uninstall leaves pre-existing plugin history alone", t => {
	const { configs, root, invoke } = scratch(t);
	const dir = configs.claude.dir;
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	invoke(["install", "claude"]);
	const hosts = path.join(root, "hosts");
	const state = path.join(hosts, readdirSync(hosts).find(name => name.startsWith("claude-")));
	const current = read(manifest);
	const entries = JSON.parse(read(state));
	const record = entries.find(([file]) => file === manifest)[1];
	record.before = '{"name":"paotui","mcpServers":"./local-servers.json"}\n';
	write(state, JSON.stringify(entries));
	const history = read(state);
	assert.match(invoke(["uninstall", "claude"])[0], /no managed installation found/);
	assert.equal(read(manifest), current);
	assert.equal(read(state), history);
});

test("Claude refuses even a copy of its own launcher registration in an unowned config", t => {
	const { configs, env, root, invoke, temp } = scratch(t);
	const relative = path.join("skills", "paotui", ".claude-plugin", "plugin.json");
	invoke(["install", "claude"]);
	const original = read(path.join(configs.claude.dir, relative));
	const unowned = path.join(temp, "Alternate Claude", relative);
	write(unowned, original);
	env.CLAUDE_CONFIG_DIR = path.join(temp, "Alternate Claude");
	const tree = readdirSync(root, { recursive: true }).sort();
	assert.throws(() => invoke(["install", "claude"], newerSource(temp, "99.0.0")), /Claude skills destination not created by the installer/);
	assert.equal(read(unowned), original);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), tree);
});

test("Claude refuses to replace or hand off its active registration to a later plugin-local overlay", t => {
	const { configs, launcher, root, invoke, temp } = scratch(t);
	const plugin = path.join(configs.claude.dir, "skills", "paotui");
	const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
	const settings = path.join(configs.claude.dir, "settings.json");
	const mcp = path.join(plugin, ".mcp.json");
	invoke(["install", "claude"]);
	write(mcp, "// Retain the user overlay.\n" + JSON.stringify({ mcpServers: parse(manifest).mcpServers }) + "\n");
	const scope = path.join(root, "hosts", readdirSync(path.join(root, "hosts")).find(name => name.startsWith("claude-")));
	const files = [mcp, manifest, settings, launcher, scope];
	const original = files.map(read);
	const tree = readdirSync(root, { recursive: true }).sort();
	for (const [command, source] of [["install"], ["install", newerSource(temp, "99.0.0")], ["uninstall"]]) {
		assert.throws(() => invoke([command, "claude"], source), error =>
			error.message.includes(mcp) && error.message.includes("registration outside the installer") &&
			error.message.includes(`rerun ${command}`));
		assert.deepEqual(files.map(read), original);
		assert.deepEqual(readdirSync(root, { recursive: true }).sort(), tree);
	}
	rmSync(mcp);
	const direct = configs.claude.file;
	const later = '{"mcpServers":{"paotui":{"command":"later"}}}\n';
	write(direct, later);
	invoke(["uninstall", "claude"]);
	assert.ok(!existsSync(manifest));
	assert.equal(read(direct), later);
});

for (const form of ["wrapped", "flat"]) test(`Claude refuses to deactivate ${form} sibling MCP servers on uninstall`, t => {
	const { configs, launcher, root, invoke } = scratch(t);
	const dir = configs.claude.dir;
	const skills = path.join(dir, "skills");
	const plugin = path.join(skills, "paotui");
	const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
	const mcp = path.join(plugin, ".mcp.json");
	const sibling = { example: { command: "keep" } };
	const original = win("// Keep the sibling declaration.\n" + JSON.stringify(form === "wrapped" ? { mcpServers: sibling } : sibling) + "\n");
	invoke(["install", "claude"]);
	write(mcp, original);
	const hosts = path.join(root, "hosts");
	const state = path.join(hosts, readdirSync(hosts).find(name => name.startsWith("claude-")));
	const files = [mcp, manifest, path.join(dir, "settings.json"), launcher, state];
	const snapshot = () => files.map(file => [read(file), statSync(file, { bigint: true }).mtimeNs]);
	const before = snapshot();
	const tree = readdirSync(root, { recursive: true }).sort();
	assert.throws(() => invoke(["uninstall", "claude"]), error =>
		error.message.includes("uninstall would disable sibling Claude MCP servers") &&
		error.message.includes(`move "example" from "${mcp}" into a separate Claude plugin, then rerun uninstall`));
	assert.deepEqual(snapshot(), before);
	assert.deepEqual(readdirSync(root, { recursive: true }).sort(), tree);

	const separate = path.join(skills, "example-plugin");
	write(path.join(separate, ".claude-plugin", "plugin.json"), '{"name":"example-plugin","version":"1.0.0"}\n');
	const moved = path.join(separate, ".mcp.json");
	renameSync(mcp, moved);
	assert.match(invoke(["uninstall", "claude"])[0], /uninstalled; restored managed edits/);
	assert.ok(!existsSync(plugin));
	assert.equal(read(moved), original);
});

for (const form of ["two referenced files", "an inline server named mcpServers"]) test(`Claude groups ${form} into one sibling uninstall recovery`, t => {
	const { configs, launcher, root, invoke } = scratch(t);
	const dir = configs.claude.dir;
	const skills = path.join(dir, "skills");
	const plugin = path.join(skills, "paotui");
	const manifest = path.join(plugin, ".claude-plugin", "plugin.json");
	const settings = path.join(dir, "settings.json");
	const inlineSiblings = form === "an inline server named mcpServers"
		? { mcpServers: { command: "keep-mcp" }, calendar: { command: "keep-calendar" } }
		: undefined;
	const declarations = inlineSiblings ? [
		["reports.json", "reports", { reports: { command: "keep-reports" } }],
		[".mcp.json", "notes", { mcpServers: { notes: { command: "keep-notes" } } }],
	] : [
		["first.json", "first", { first: { command: "keep-first" } }],
		["second.json", "second", { mcpServers: { second: { command: "keep-second" } } }],
		[".mcp.json", "local", { mcpServers: { local: { command: "keep-local" } } }],
	];
	invoke(["install", "claude"]);
	const inline = parse(manifest).mcpServers;
	const references = declarations.filter(([file]) => file !== ".mcp.json").map(([file]) => `./${file}`);
	write(manifest, editConfig("json", read(manifest), [[["mcpServers"], [{ ...inline, ...inlineSiblings }, ...references]]]));
	const originals = declarations.map(([name, , definition]) => {
		const original = win("// Keep the sibling declaration.\n" + JSON.stringify(definition) + "\n");
		write(path.join(plugin, name), original);
		return original;
	});
	const hosts = path.join(root, "hosts");
	const state = path.join(hosts, readdirSync(hosts).find(name => name.startsWith("claude-")));
	const files = [manifest, settings, launcher, state, ...declarations.map(([name]) => path.join(plugin, name))];
	const snapshot = () => files.map(file => [read(file), statSync(file, { bigint: true }).mtimeNs]);
	const tree = () => [dir, root].map(directory => readdirSync(directory, { recursive: true }).sort());
	const before = snapshot(), paths = tree();
	const args = ["uninstall", "claude"];
	assert.throws(() => invoke(args), ({ message }) => {
		assert.match(message, /uninstall would disable sibling Claude MCP servers/);
		for (const [file, name] of declarations) assert.ok(message.includes(`"${name}" from "${path.join(plugin, file)}"`), message);
		if (inlineSiblings) assert.ok(message.includes(`"mcpServers", "calendar" from "${manifest}"`), message);
		assert.ok(message.includes(`restore the installer-managed inline MCP definition in "${manifest}"`), message);
		assert.ok(message.includes(state), message);
		assert.equal(message.match(/rerun uninstall/g)?.length, 1, message);
		return true;
	});
	assert.deepEqual(snapshot(), before);
	assert.deepEqual(tree(), paths);

	const separate = path.join(skills, "keep-siblings");
	const separateManifest = path.join(separate, ".claude-plugin", "plugin.json");
	const moved = JSON.stringify({ name: "keep-siblings", version: "1.0.0", mcpServers: inlineSiblings ? [inlineSiblings, ...references] : references });
	write(separateManifest, moved);
	for (const [file] of declarations) renameSync(path.join(plugin, file), path.join(separate, file));
	write(manifest, editConfig("json", read(manifest), [[["mcpServers"], inline]]));
	assert.match(invoke(args)[0], /uninstalled; restored managed edits/);
	assert.ok(!existsSync(plugin));
	assert.equal(read(separateManifest), moved);
	assert.deepEqual(declarations.map(([file]) => read(path.join(separate, file))), originals);
});

test("Claude refuses incompatible saved data for two disabled plugins before writing", t => {
	const { configs, invoke, launcher } = scratch(t);
	const { dir } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const original = '{"enabledPlugins":{"paotui@paotui":false,"paotui@skills-dir":false}}\n';
	const legacy = path.join(dir, "plugins", "data", "paotui-paotui", "settings.json");
	const skills = path.join(dir, "plugins", "data", "paotui-skills-dir", "settings.json");
	write(settings, original);
	write(legacy, '{"takeover":"refuse","max_width":777}\n');
	write(skills, '{"takeover":"prefer"}\n');
	assert.throws(() => invoke(["install", "hermes", "claude"]), error =>
		error.message.includes("Conflicting paotui setting 'takeover'") && error.message.includes(legacy) && error.message.includes(skills));
	assert.equal(read(settings), original);
	assert.ok(!existsSync(launcher));
	assert.ok(!existsSync(configs.hermes.dir));
	write(skills, '{"takeover":"refuse"}\n');
	invoke(["install", "claude"]);
	assert.equal(read(settings), original);
});

test("Claude keeps user changes to its own plugin preference", t => {
	const { configs, invoke, temp } = scratch(t);
	const { dir } = configs.claude;
	const settings = path.join(dir, "settings.json");
	const manifest = path.join(dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	const id = "paotui@skills-dir";
	invoke(["install", "claude"]);
	assert.equal(parse(settings).enabledPlugins[id], true);
	const removed = editConfig("json", read(settings), [[["enabledPlugins", id], undefined, "delete"]]);
	write(settings, removed);
	invoke(["install", "claude"], newerSource(temp, "99.0.0"));
	assert.equal(read(settings), removed);
	assert.equal(parse(manifest).version, "99.0.0");
	for (const enabled of [false, true]) {
		const changed = editConfig("json", read(settings), [[["enabledPlugins", id], enabled]]);
		write(settings, changed);
		invoke(["install", "claude"]);
		assert.equal(read(settings), changed);
	}
});
for (const endpoint of ["stdio", "serverUrl", "url", "httpUrl"]) test(`Antigravity keeps direct ${endpoint} settings and its existing permission namespace`, t => {
	const { configs, launcher, invoke, temp, env } = scratch(t);
	const { dir, file } = configs.agy;
	const plugin = path.join(dir, "plugins", "paotui");
	const settings = path.join(env.HOME, ".gemini", "antigravity-cli", "settings.json");
	const policyText = win(JSON.stringify({ permissions: { deny: ["mcp(paotui/click)"] } }, null, 2) + "\n");
	const options = {
		disabled: true, enabledTools: ["list_windows"], disabledTools: ["click", "type_text"],
		cwd: temp, timeoutSeconds: 37, tools: { list_windows: { eager: true } },
		env: { PAOTUI_TAKEOVER: "refuse", CUSTOM_SETTING: "fixture" },
	};
	const transport = endpoint === "stdio" ? { command: "node", args: ["old.mjs"] } : {
		type: "http", [endpoint]: "http://127.0.0.1:9/mcp", headers: { "X-Fixture": "test only" },
		...(endpoint === "url" ? { oauth: { clientId: "fixture-client" } } : { authProviderType: "google_credentials" }),
	};
	const unrelated = { command: "other" };
	const original = win(JSON.stringify({ mcpServers: { paotui: { ...transport, ...options }, unrelated } }, null, 2) + "\n");
	write(file, original);
	write(settings, policyText);
	invoke(["install", "agy"]);
	assert.deepEqual(parse(file), { mcpServers: { paotui: { ...options, command: process.execPath, args: [launcher] }, unrelated } });
	assert.equal(read(settings), policyText);
	assert.ok(!existsSync(path.join(plugin, "mcp_config.json")), "guidance must not expose a second MCP server");
	assert.match(read(path.join(plugin, "rules", "AGENTS.md")), /paotui/);
	const installed = read(file);
	assert.equal(invoke(["install", "agy"])[0], "agy: already configured");
	assert.equal(read(file), installed);
	invoke(["uninstall", "agy"]);
	assert.equal(read(file), original);
	assert.equal(read(settings), policyText);
	assert.ok(!existsSync(path.join(plugin, "plugin.json")));
});

test("install refuses a direct server alongside an Antigravity plugin without writing", t => {
	const { configs, root, invoke } = scratch(t);
	const { dir, file } = configs.agy;
	const other = path.join(dir, "plugins", "paotui", "mcp_config.json");
	const directText = '{"mcpServers":{"paotui":{"command":"restricted","env":{"PAOTUI_TAKEOVER":"refuse"}}}}\n';
	const otherText = '{"mcpServers":{"paotui":{"command":"conflicting"}}}\n';
	write(file, directText);
	write(other, otherText);
	assert.throws(() => invoke(["install", "omp", "agy"]), error =>
		error.message.includes(file) && error.message.includes(other) &&
		error.message.includes("different MCP permission namespaces") && error.message.includes("rerun install"));
	assert.equal(read(file), directText);
	assert.equal(read(other), otherText);
	assert.ok(!existsSync(configs.omp.dir));
	assert.deepEqual(readdirSync(root), []);
});

for (const endpoint of ["serverUrl", "url", "httpUrl"]) test(`Antigravity migrates a bundled ${endpoint} entry to stdio and restores it`, t => {
	const { configs, launcher, invoke } = scratch(t);
	const { dir, file } = configs.agy;
	const bundled = path.join(dir, "plugins", "paotui", "mcp_config.json");
	const options = {
		timeoutSeconds: 37, disabled: true, enabledTools: ["capabilities"], disabledTools: ["click"],
		tools: { capabilities: { eager: true } },
	};
	const auth = endpoint === "url" ? { oauth: { clientId: "fixture-client" } } : { authProviderType: "google_credentials" };
	const unrelated = { serverUrl: "http://127.0.0.1:9/other", timeoutSeconds: 11 };
	const original = win(JSON.stringify({ mcpServers: {
		paotui: { [endpoint]: "http://127.0.0.1:9/mcp", headers: { "X-Fixture": "keep on restoration" }, ...auth, ...options },
		unrelated,
	} }, null, 2) + "\n");
	write(bundled, original);
	invoke(["install", "agy"]);
	assert.deepEqual(parse(bundled), { mcpServers: { paotui: { ...options, command: process.execPath, args: [launcher] }, unrelated } });
	assert.ok(!existsSync(file), "the server remains bundled in the plugin");
	const installed = read(bundled);
	const reinstall = invoke(["install", "agy"]);
	assert.equal(reinstall[0], "agy: already configured");
	assert.ok(!reinstall.some(line => line.startsWith("Backup:")));
	assert.equal(read(bundled), installed);
	invoke(["uninstall", "agy"]);
	assert.equal(read(bundled), original);
});

for (const scope of ["direct", "bundled"]) test(`Antigravity keeps later disablement when uninstalling an upgraded ${scope} server`, t => {
	const { configs, invoke, temp } = scratch(t);
	const { dir, file } = configs.agy;
	const server = scope === "direct" ? file : path.join(dir, "plugins", "paotui", "mcp_config.json");
	const original = { mcpServers: { paotui: { command: "old", args: ["old.mjs"] }, review: { command: "keep" } } };
	write(server, JSON.stringify(original));
	invoke(["install", "agy"]);
	const keys = ["mcpServers", "paotui", "disabled"];
	const disabled = editConfig("json", read(server), [[keys, true]]);
	write(server, disabled);
	invoke(["install", "agy"], newerSource(temp, "99.0.0"));
	assert.equal(read(server), disabled);
	invoke(["uninstall", "agy"]);
	original.mcpServers.paotui.disabled = true;
	assert.deepEqual(parse(server), original);
});

test("install retains OMP environment, working directory and client timeout", t => {
	const { configs, launcher, temp, invoke } = scratch(t);
	const { file } = configs.omp;
	const before = {
		type: "stdio", command: "node", args: ["old.mjs"], env: { PAOTUI_TAKEOVER: "refuse", PAOTUI_MAX_WIDTH: "811" },
		cwd: temp, timeout: 41000, requestIdFormat: "string", instructions: false,
	};
	const original = `{"mcpServers":{"paotui":${JSON.stringify(before)}}}\n`;
	write(file, original);
	invoke(["install", "omp"]);
	assert.deepEqual(parse(file).mcpServers.paotui, { ...before, command: process.execPath, args: [launcher] });
	invoke(["uninstall", "omp"]);
	assert.equal(read(file), original);
});

for (const version of [1, 2]) test(`OpenCode ${version} keeps its configuration shape, options and unrelated entries`, t => {
	const { configs, launcher, root, temp, invoke } = scratch(t);
	const { file } = configs.opencode;
	const server = {
		type: "local", command: ["node", "old.mjs"], environment: { PAOTUI_TAKEOVER: "refuse", PAOTUI_MAX_WIDTH: "822" },
		cwd: temp, codemode: false,
		...(version === 1 ? { enabled: false, timeout: 42000 } : { disabled: true, timeout: { startup: 30000, execution: 42000 } }),
	};
	const other = { type: "remote", url: "http://127.0.0.1:9" };
	const pluginKey = version === 1 ? "plugin" : "plugins";
	const config = { [pluginKey]: ["file:///unrelated-plugin.js"], mcp: {
		review: other,
		...(version === 1 ? { paotui: server } : { servers: { paotui: server } }),
	} };
	const original = `// Keep this comment.\n${JSON.stringify(config, null, "\t")}\n`;
	write(file, original);
	invoke(["install", "opencode"]);
	const after = parse(file);
	assert.deepEqual(version === 1 ? after.mcp.paotui : after.mcp.servers.paotui,
		{ ...server, command: [process.execPath, launcher] });
	if (version === 1) assert.equal(after.mcp.servers, undefined);
	assert.deepEqual(after.mcp.review, other);
	assert.deepEqual(after[pluginKey], [...config[pluginKey], pathToFileURL(path.join(root, "packages", "opencode", "paotui")).href]);
	assert.match(read(file), /^\/\/ Keep this comment\./);
	invoke(["uninstall", "opencode"]);
	assert.equal(read(file), original);
});

const availabilityFixtures = [
	["Codex", "codex", "toml", "[mcp_servers.paotui]\ncommand = \"old\"\n", ["mcp_servers", "paotui"], ["enabled"], false, true],
	["OMP list", "omp", "json", '{"mcpServers":{"paotui":{"command":"old"}}}\n', ["mcpServers", "paotui"], ["disabledServers"], ["paotui", "keep"], ["keep"]],
	["OMP flag", "omp", "json", '{"mcpServers":{"paotui":{"command":"old"}}}\n', ["mcpServers", "paotui"], ["enabled"], false, true],
	["OpenCode 1", "opencode", "json", '{"mcp":{"paotui":{"type":"local","command":["old"]}}}\n', ["mcp", "paotui"], ["enabled"], false, true],
	["OpenCode 2", "opencode", "json", '{"plugins":[],"mcp":{"servers":{"paotui":{"type":"local","command":["old"]}}}}\n', ["mcp", "servers", "paotui"], ["disabled"], true, false],
	["Hermes", "hermes", "yaml", "mcp_servers:\n  paotui:\n    command: old\n", ["mcp_servers", "paotui"], ["enabled"], false, true],
];

for (const [label, host, format, seed, server, flag, off, on] of availabilityFixtures) {
	const keys = flag[0] === "disabledServers" ? flag : [...server, ...flag];
	const get = (config, path) => path.reduce((value, key) => value?.[key], config);
	const configured = (text, value) => editConfig(format, text, [[keys, value]]);
	const command = launcher => host === "opencode" ? [process.execPath, launcher] : process.execPath;
	test(`${label} migrates an existing disabled server without turning it on`, t => {
		const { configs, launcher, invoke, temp } = scratch(t);
		const { file } = configs[host];
		const original = configured(seed, off);
		write(file, original);
		assert.throws(() => invoke(["install", "agy", host, "--exclusive"]), /paotui is disabled; rerun install without --exclusive/);
		assert.equal(read(file), original);
		assert.ok(!existsSync(configs.agy.dir));
		assert.ok(!existsSync(launcher));
		invoke(["install", host]);
		assert.deepEqual(get(parse(file, format), keys), off);
		assert.deepEqual(get(parse(file, format), [...server, "command"]), command(launcher));
		write(file, configured(read(file), on));
		invoke(["install", host, "--exclusive"], newerSource(temp, "99.0.0"));
		assert.deepEqual(get(parse(file, format), keys), on);
		invoke(["uninstall", host]);
		const expected = configured(original, on);
		assert.deepEqual(parse(file, format), format === "json" ? JSON.parse(expected) : readConfig(format, expected));
	});

	test(`${label} honours a disablement added after install without accepting other overlapping edits`, t => {
		const { configs, env, launcher, invoke, temp } = scratch(t);
		const { file } = configs[host];
		if (label === "OpenCode 2") write(file, '{"plugins":[],"mcp":{"servers":{}}}\n');
		const version = JSON.parse(read(path.join(checkout, "package.json"))).version;
		invoke(["install", host, "--exclusive"]);
		assert.deepEqual(get(parse(file, format), [...server, "command"]), command(launcher));
		const disabled = configured(read(file), off);
		write(file, disabled);
		const source = newerSource(temp, "99.0.0");
		assert.throws(() => invoke(["install", host, "--exclusive"], source), /paotui is disabled; rerun install without --exclusive/);
		assert.equal(read(file), disabled);
		assert.equal(probeVersion(launcher, env), version);
		invoke(["install", host], source);
		assert.equal(read(file), disabled);
		assert.equal(probeVersion(launcher, env), "99.0.0");
		const changed = editConfig(format, disabled, [[[...server, "command"], host === "opencode" ? ["other"] : "other"]]);
		write(file, changed);
		assert.throws(() => invoke(["install", host], source), /changes overlap paotui's edits/);
		assert.equal(read(file), changed);
		write(file, disabled);
		invoke(["uninstall", host]);
		const restored = existsSync(file) ? parse(file, format) : {};
		assert.equal(get(restored, server), undefined);
		if (keys === flag) assert.deepEqual(get(restored, keys), off);
	});
}

for (const style of ["block", "flow"]) for (const boundary of ["sibling", "eof"]) test(`Hermes round-trips ${style} args at ${boundary} with CRLF and comments`, t => {
	const { configs, launcher, invoke } = scratch(t);
	const { file } = configs.hermes;
	const first = "    args:\n      - old # Keep the first note.";
	const args = style === "flow" ? '    args: [old, # Keep the first note.\n      old-extra # Keep the final note.\n    ]'
		: boundary === "eof" ? first : `${first}\n      - old-extra # Keep the final note.`;
	const sibling = boundary === "sibling" ? "\n    enabled: false # Keep the sibling note.\n" : "";
	const original = win(`plugins: {enabled: [paotui]}\nmcp_servers:\n  paotui:\n    command: old\n${args}${sibling}`);
	write(file, original);
	invoke(["install", "hermes"]);
	const migrated = read(file);
	assert.deepEqual(parse(file, "yaml").mcp_servers.paotui.args, [launcher]);
	assert.ok(migrated.includes("# Keep the first note."));
	if (args !== first) assert.ok(migrated.includes("# Keep the final note."));
	assert.ok(!migrated.replaceAll("\r\n", "").includes("\n"), migrated);
	if (style === "block") assert.match(migrated, /args:\r\n {6}- /);
	if (boundary === "sibling") assert.match(migrated, /^ {4}enabled: false # Keep the sibling note\.\r$/m);
	const footer = "\r\n# Keep the later footer.\r\n";
	write(file, migrated + footer);
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), original + footer);
});

for (const scope of ["flow args", "block args", "whole server"]) test(`Hermes detaches shared ${scope} without changing sibling values`, t => {
	const { configs, launcher, invoke } = scratch(t);
	const { file } = configs.hermes;
	const args = scope === "block args" ? "    args: &shared\n      - old.mjs # original args" : "    args: &shared [old.mjs] # original args";
	const entries = scope === "whole server"
		? `  paotui: &shared {command: node, args: [old.mjs], enabled: false} # original server
  sibling_a: *shared # first reference
  sibling_b: {<<: *shared, args: [own.mjs]} # local arguments`
		: `  paotui:\n    command: node\n${args}
  sibling_a: {command: node, args: *shared} # first reference
  sibling_b: {command: node, args: *shared, timeout: 52} # local timeout`;
	const original = win(`plugins: {enabled: [paotui]}
mcp_servers:
${entries}
  unaffected: {command: node, args: &other [another.mjs]}
  unaffected_alias: {command: node, args: *other} # unrelated alias
`);
	write(file, original);
	const before = parse(file, "yaml").mcp_servers;
	invoke(["install", "hermes"]);
	const installed = read(file);
	const after = parse(file, "yaml").mcp_servers;
	assert.deepEqual(after.paotui, { ...before.paotui, command: process.execPath, args: [launcher] });
	for (const name of ["sibling_a", "sibling_b", "unaffected", "unaffected_alias"]) assert.deepEqual(after[name], before[name]);
	assert.match(installed, /sibling_b: .*?\*shared/);
	assert.match(installed, /unaffected_alias: \{command: node, args: \*other\} # unrelated alias/);
	for (const comment of original.match(/#[^\r\n]+/g)) assert.ok(installed.includes(comment), comment);
	invoke(["install", "hermes"]);
	assert.equal(read(file), installed);
	const footer = "\r\n# Keep the later footer.\r\n";
	write(file, installed + footer);
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), original + footer);
});

test("Hermes detaches incoming registration and argument aliases at their use sites", t => {
	const { configs, launcher, invoke } = scratch(t);
	const { file } = configs.hermes;
	const original = `defaults: &server {command: node, args: &args [old.mjs], timeout: 52}
mcp_servers:
  paotui: *server # replace only this reference
  sibling: *server
  other: {command: node, args: *args}
`;
	write(file, original);
	const before = parse(file, "yaml");
	invoke(["install", "hermes"]);
	const after = parse(file, "yaml");
	assert.deepEqual(after.mcp_servers.paotui, { command: process.execPath, args: [launcher], timeout: 52 });
	assert.deepEqual(after.defaults, before.defaults);
	assert.deepEqual(after.mcp_servers.sibling, before.mcp_servers.sibling);
	assert.deepEqual(after.mcp_servers.other, before.mcp_servers.other);
	assert.match(read(file), /sibling: \*server\n {2}other: \{command: node, args: \*args\}/);
	assert.match(read(file), /# replace only this reference/);
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), original);
});

for (const flag of ["false", "no"]) test(`Hermes respects inherited enabled: ${flag} and migrates inherited environment`, t => {
	const { configs, launcher, invoke, root, temp } = scratch(t);
	const { file } = configs.hermes;
	const data = path.join(temp, "old settings");
	write(path.join(data, "settings.json"), '{"max_width":888}\n');
	const original = `defaults: &base
  enabled: ${flag}
  command: node
  env: {PAOTUI_DATA_DIR: ${JSON.stringify(data)}, KEEP: sample}
mcp_servers:
  paotui:
    <<: *base
    args: [old.mjs]
  sibling: {<<: *base, args: [sibling.mjs]}
`;
	write(file, original);
	assert.throws(() => invoke(["install", "hermes", "--exclusive"]), /paotui is disabled; rerun install without --exclusive/);
	assert.equal(read(file), original);
	assert.ok(!existsSync(launcher));
	const before = readConfig("yaml", original, "1.1");
	invoke(["install", "hermes"]);
	const after = readConfig("yaml", read(file), "1.1");
	assert.deepEqual(after.mcp_servers.paotui, { ...before.mcp_servers.paotui, command: process.execPath, args: [launcher] });
	assert.deepEqual(after.mcp_servers.sibling, before.mcp_servers.sibling);
	assert.deepEqual(parse(path.join(root, "data", "settings.json")), { max_width: 888 });
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), original);
});

for (const [name, original] of [
	["inherited root server table", "defaults: &base {mcp_servers: {sibling: {command: node, args: [other.mjs]}}}\n<<: *base\n"],
	["inherited registration", "defaults: &base {paotui: {command: node, env: {KEEP: sample}}, sibling: {command: node}}\nmcp_servers: {<<: *base}\n"],
	["inherited plugin list", "defaults: &base {enabled: [other-addon]}\nplugins: {<<: *base}\n"],
	["inherited URL", "defaults: &base {url: 'http://127.0.0.1:9/old'}\nmcp_servers: {paotui: {<<: *base}}\n"],
	["inherited URL behind a local override", "defaults: &base {url: 'http://127.0.0.1:9/old'}\nmcp_servers: {paotui: {<<: *base, url: 'http://127.0.0.1:9/explicit'}}\n"],
	["shared mapping containing an alias", "defaults: &env {KEEP: sample}\nmcp_servers: {paotui: &server {command: node, env: *env}, sibling: *server}\n"],
]) test(`Hermes refuses an unsafe edit to ${name} before writing`, t => {
	const { configs, invoke, root } = scratch(t);
	const { file } = configs.hermes;
	write(file, original);
	assert.throws(() => invoke(["install", "omp", "hermes"]), /Cannot edit .*expand the YAML alias or merge into explicit values and retry/);
	assert.equal(read(file), original);
	assert.ok(!existsSync(configs.omp.dir));
	assert.deepEqual(readdirSync(root), []);
});

for (const scope of ["command alias", "server merge"]) test(`Hermes uninstall keeps the effective command of a later sibling ${scope}`, t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	write(file, "plugins: {enabled: [paotui]}\nmcp_servers:\n  paotui:\n    command: old-adapter\n    args: [old.mjs]\n");
	invoke(["install", "hermes"]);
	const installed = read(file);
	const live = scope === "command alias"
		? installed.replace("    command:", "    command: &live") + "  sibling: {command: *live, args: [other.mjs]} # later sibling\n"
		: installed.replace("  paotui:", "  paotui: &live") + "  sibling: {<<: *live, args: [other.mjs]} # later sibling\n";
	write(file, live);
	const sibling = parse(file, "yaml").mcp_servers.sibling;
	assert.equal(sibling.command, process.execPath);
	invoke(["uninstall", "hermes"]);
	assert.deepEqual(parse(file, "yaml").mcp_servers, { paotui: { command: "old-adapter", args: ["old.mjs"] }, sibling });
	assert.match(read(file), /# later sibling/);
});

test("Hermes refuses uninstall when detachment would break a later sibling's alias chain", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	const original = "defaults: &env {KEEP: sample}\nplugins: {enabled: [paotui]}\nmcp_servers:\n  paotui:\n    command: old\n    env: *env\n";
	write(file, original);
	invoke(["install", "hermes"]);
	const live = read(file).replace("  paotui:", "  paotui: &live") + "  sibling: *live # later sibling\n";
	write(file, live);
	assert.throws(() => invoke(["uninstall", "hermes"]), /Cannot edit .*expand the YAML alias or merge into explicit values and retry/);
	assert.equal(read(file), live);
	assert.ok(existsSync(path.join(configs.hermes.dir, "plugins", "paotui", "plugin.yaml")));
});

test("install keeps effective cache and plugin settings without copying other files", t => {
	const { env, root, configs, invoke } = scratch(t);
	const cache = path.join(env.HOME, ".cache", "paotui");
	const oldCache = '{"takeover":"refuse","max_width":777,"unrecognised":"fixture only"}\n';
	const plugin = path.join(configs.claude.dir, "plugins", "data", "paotui-paotui", "settings.json");
	write(path.join(cache, "settings.json"), oldCache);
	write(path.join(cache, "auth-fixture.json"), '{"fixture":true}\n');
	write(path.join(env.HOME, ".cache", "claude-computer", "settings.json"), '{"takeover":"prefer"}\n');
	write(plugin, '{"max_height":666}\n');
	invoke(["install", "claude", "hermes"]);
	const data = path.join(root, "data", "settings.json");
	assert.deepEqual(JSON.parse(read(data)), { takeover: "refuse", max_width: 777, max_height: 666 });
	assert.deepEqual(readdirSync(path.dirname(data)), ["settings.json"]);
	assert.equal(read(path.join(cache, "settings.json")), oldCache);
	const manifest = path.join(configs.claude.dir, "skills", "paotui", ".claude-plugin", "plugin.json");
	const settings = path.join(configs.claude.dir, "settings.json");
	const effective = () => probeClaudeSettings(manifest, settings, env);
	assert.equal(effective().takeover, "refuse");
	write(data, '{"takeover":"refuse","max_width":778,"max_height":666}\n');
	invoke(["install", "claude", "hermes"]);
	invoke(["uninstall", "hermes"]);
	assert.equal(JSON.parse(read(data)).max_width, 778);
	assert.equal(effective().max_width, 778);
});

test("install refuses conflicting settings before changing either host or the release", t => {
	const { env, temp, root, launcher, configs, invoke } = scratch(t);
	const oldData = path.join(temp, "Other Data");
	const cache = path.join(env.HOME, ".cache", "claude-computer", "settings.json");
	const oldOmp = JSON.stringify({ mcpServers: { paotui: { command: "node", env: { PAOTUI_DATA_DIR: oldData } } } });
	const oldHermes = "# Hermes\nmcp_servers: {}\n";
	write(cache, '{"takeover":"refuse"}\n');
	write(path.join(oldData, "settings.json"), '{"takeover":"prefer"}\n');
	write(configs.omp.file, oldOmp);
	write(configs.hermes.file, oldHermes);
	assert.throws(() => invoke(["install", "omp", "hermes", "--exclusive"]), error =>
		error.message.includes("Conflicting paotui setting 'takeover'") && error.message.includes(cache) &&
		error.message.includes(oldData) && error.message.includes("rerun install"));
	assert.equal(read(configs.omp.file), oldOmp);
	assert.equal(read(configs.hermes.file), oldHermes);
	for (const file of [launcher, path.join(root, "data"), path.join(root, "backups"), configs.omp.plugins]) {
		assert.ok(!existsSync(file), file);
	}
	write(path.join(oldData, "settings.json"), '{"takeover":"refuse","ax_timeout_ms":1200}\n');
	invoke(["install", "omp", "hermes"]);
	assert.deepEqual(JSON.parse(read(path.join(root, "data", "settings.json"))), { takeover: "refuse", ax_timeout_ms: 1200 });
});

test("Hermes uninstall retains unrelated YAML changes and a footer after an unterminated original line", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	const original = "# Hermes\nunrelated: original\nmcp_servers:\n  paotui:\n    url: http://127.0.0.1:9";
	write(file, win(original));
	invoke(["install", "hermes", "--exclusive"]);
	const footer = "# Unrelated settings added after installation.\r\n";
	write(file, read(file).replace("unrelated: original", "unrelated: changed") + footer);
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), `${win(original.replace("unrelated: original", "unrelated: changed"))}\r\n${footer}`);
});

test("Hermes uninstall keeps siblings added to a formerly null MCP mapping", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	const original = "# User config\nmcp_servers: # Originally empty.\nmodel: example\n";
	const sibling = '  unrelated: {command: "node", args: ["--version"]} # Keep the sibling.\n';
	write(file, original);
	invoke(["install", "hermes", "--exclusive"]);
	const installed = read(file);
	const managed = parse(file, "yaml").mcp_servers.paotui;
	const edited = installed.replace(/^mcp_servers: .*\n/m,
		`mcp_servers: # Originally empty.\n  paotui: ${JSON.stringify(managed)}\n${sibling}`);
	assert.notEqual(edited, installed);
	const overlap = edited.replace(JSON.stringify(process.execPath), '"other"');
	assert.notEqual(overlap, edited);
	write(file, overlap);
	assert.throws(() => invoke(["uninstall", "hermes"]), /changes overlap paotui's edits at mcp_servers\.paotui/);
	assert.equal(read(file), overlap);
	write(file, edited);
	invoke(["uninstall", "hermes"]);
	assert.deepEqual(parse(file, "yaml"), { mcp_servers: { unrelated: { command: "node", args: ["--version"] } }, model: "example" });
	assert.equal(read(file), original.replace("model: example", `${sibling}model: example`));
});

test("Hermes uninstall removes only its member from a formerly scalar toolset list", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	write(file, "agent: {disabled_toolsets: web} # Keep the original note.\n");
	invoke(["install", "hermes", "--exclusive"]);
	const installed = read(file);
	const edited = installed.replace(/(\["web",\s*"computer_use")\]/,
		'$1,\n  "image_gen" # Keep the added toolset note.\n  ]');
	assert.notEqual(edited, installed);
	write(file, win(edited));
	invoke(["uninstall", "hermes"]);
	assert.deepEqual(parse(file, "yaml"), { agent: { disabled_toolsets: ["web", "image_gen"] } });
	assert.ok(read(file).includes('"image_gen" # Keep the added toolset note.\r\n'));
	assert.ok(read(file).includes("# Keep the original note.\r\n"));
});

test("Hermes uninstall restores original YAML forms when only a footer is added", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	const original = "mcp_servers:\nagent:\n  disabled_toolsets: 'web, terminal' # Keep the toolset note.\n";
	const footer = "# Keep the later footer.\n";
	write(file, original);
	invoke(["install", "hermes", "--exclusive"]);
	write(file, read(file) + footer);
	invoke(["uninstall", "hermes"]);
	assert.equal(read(file), original + footer);
});

test("uninstall keeps MCP servers and comments added to new host configs", t => {
	const { configs, invoke } = scratch(t);
	const hosts = ["omp", "opencode", "hermes"];
	assert.ok(!invoke(["install", ...hosts]).some(line => line.startsWith("Backup:")));
	const { omp, opencode, hermes } = configs;
	const sibling = { command: "unrelated" };
	const remote = { type: "remote", url: "http://127.0.0.1:9" };
	const note = "// Keep the local JSONC comment.";
	const ompText = `${note}\r\n${win(JSON.stringify({ mcpServers: { ...parse(omp.file).mcpServers, sibling } }, null, 2))}\r\n`;
	const open = parse(opencode.file);
	const openText = `${note}\r\n${win(JSON.stringify({ ...open, mcp: { ...open.mcp, sibling: remote } }, null, 2))}\r\n`;
	const yamlSibling = "  # Keep the local YAML comment.\n  sibling:\n    command: unrelated # Keep the inline comment.\n";
	const hermesText = win(read(hermes.file).replace("\nplugins:", `\n${yamlSibling}plugins:`) + "# Keep the footer.\n");
	for (const [file, text] of [[omp.file, ompText], [opencode.file, openText], [hermes.file, hermesText]]) write(file, text);

	const output = hosts.flatMap(host => invoke(["uninstall", host]));
	assert.deepEqual(parse(omp.file), { mcpServers: { sibling } });
	assert.deepEqual(parse(opencode.file), { mcp: { sibling: remote } });
	for (const file of [omp.file, opencode.file]) assert.ok(read(file).startsWith(`${note}\r\n`));
	assert.equal(read(hermes.file), win(`mcp_servers:\n${yamlSibling}# Keep the footer.\n`));
	const backups = output.filter(line => line.startsWith("Backup: ")).flatMap(line => {
		const dir = line.slice("Backup: ".length);
		return readdirSync(dir).map(file => read(path.join(dir, file)));
	});
	for (const text of [ompText, openText, hermesText]) assert.ok(backups.includes(text));
});

test("uninstall keeps sibling MCP servers added to existing OMP, OpenCode and Hermes configs", t => {
	const { configs, invoke } = scratch(t);
	const sibling = { command: "keep" };
	const original = { command: "original" };
	const open = { type: "local", command: ["original"] };
	const remote = { type: "remote", url: "http://127.0.0.1:9" };
	const note = "Keep this sibling-server comment.";
	const fixtures = [
		["omp", "json", '{"instructions":[]}\n', /("mcpServers"\s*:\s*\{)/,
			`\n  // ${note}\n  "unrelated": ${JSON.stringify(sibling)},\n`,
			{ instructions: [], mcpServers: { unrelated: sibling } }],
		["opencode", "json", '{"plugins":["file:///original.js"],"mcp":{"servers":{"original":{"type":"local","command":["original"]}}}}\n', /("servers"\s*:\s*\{)/,
			`\n  // ${note}\n  "unrelated": ${JSON.stringify(remote)},\n`,
			{ plugins: ["file:///original.js"], mcp: { servers: { original: open, unrelated: remote } } }],
		["hermes", "yaml", "model: original\nmcp_servers:\n  original:\n    command: original\n", /(mcp_servers:\n)/,
			`  # ${note}\n  unrelated:\n    command: keep\n`,
			{ model: "original", mcp_servers: { original, unrelated: sibling } }],
	];
	for (const [host, format, original, anchor, siblingText, expected] of fixtures) {
		const { file } = configs[host];
		write(file, original);
		invoke(["install", host]);
		const installed = read(file);
		assert.match(installed, anchor);
		write(file, installed.replace(anchor, `$1${siblingText}`));
		invoke(["uninstall", host]);
		assert.deepEqual(parse(file, format), expected, host);
		assert.ok(read(file).includes(siblingText.trimEnd().replace(/,$/, "")), host);
	}
});

test("uninstall removes only paotui from a newly created plugin list", t => {
	const { configs, invoke } = scratch(t);
	const { opencode, hermes } = configs;
	const openPlugin = '["file:///unrelated.js", {"mode":"keep"}]';
	const note = "Keep this unrelated plugin and its comment.";
	invoke(["install", "opencode", "hermes"]);
	const open = read(opencode.file);
	const yaml = read(hermes.file);
	assert.match(open, /"plugin": \[/);
	assert.match(yaml, /    - paotui\n/);
	write(opencode.file, open.replace(/("plugin": \[)/, `$1${openPlugin}, /* ${note} */ `));
	write(hermes.file, win(yaml.replace("    - paotui\n", `    - paotui\n    - unrelated # ${note}\n`)));
	invoke(["uninstall", "opencode"]);
	invoke(["uninstall", "hermes"]);
	assert.deepEqual(parse(opencode.file), { plugin: [JSON.parse(openPlugin)] });
	assert.ok(read(opencode.file).includes(`/* ${note} */`));
	assert.equal(read(hermes.file), win(`plugins:\n  enabled:\n    - unrelated # ${note}\n`));
});

test("install and uninstall preserve a disabled Hermes guidance plugin and later YAML list members", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.hermes;
	write(file, "plugins:\n  disabled:\n    - paotui\n    - original # Original plugin.\n");
	invoke(["install", "hermes"]);
	const installed = read(file);
	write(file, win(installed.replace("    - original # Original plugin.\n",
		"    - unrelated # Added after install.\n    - original # Original plugin.\n")));
	invoke(["uninstall", "hermes"]);
	assert.deepEqual(parse(file, "yaml"), { plugins: { disabled: ["paotui", "unrelated", "original"] } });
	assert.ok(read(file).includes("    - unrelated # Added after install.\r\n"));
	assert.ok(read(file).includes("    - original # Original plugin.\r\n"));
});

test("uninstall keeps comments in an otherwise empty MCP collection", t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.omp;
	invoke(["install", "omp"]);
	const note = "// Keep this unrelated MCP collection note.";
	const installed = read(file);
	assert.match(installed, /"mcpServers": \{/);
	write(file, installed.replace('"mcpServers": {', `"mcpServers": {\n    ${note}`));
	invoke(["uninstall", "omp"]);
	assert.deepEqual(parse(file), { mcpServers: {} });
	assert.match(read(file), /"mcpServers": \{\n    \/\/ Keep this unrelated MCP collection note\./);
});

for (const existing of [false, true]) test(`uninstall protects overlapping edits ${existing ? "with" : "without"} an original backup`, t => {
	const { configs, invoke } = scratch(t);
	const { file } = configs.omp;
	const original = '{ "mcpServers": { "paotui": { "command": "OLD" } } }\n';
	if (existing) write(file, original);
	const output = invoke(["install", "omp"]);
	const installed = read(file);
	const edits = [
		installed.replace(JSON.stringify(process.execPath), '"MODIFIED"'),
		installed.replace(/("paotui"\s*:\s*\{)/, '$1 "env":{"EXAMPLE":"keep"},'),
	];
	for (const edited of edits) {
		assert.notEqual(edited, installed);
		write(file, edited);
		assert.throws(() => invoke(["uninstall", "omp"]), error => {
			assert.match(error.message, /changes overlap paotui's edits at mcpServers\.paotui/);
			if (existing) {
				const backup = /backup in (.+)$/.exec(error.message)?.[1];
				assert.equal(path.dirname(backup), output.find(line => line.startsWith("Backup: ")).slice("Backup: ".length));
				assert.equal(read(backup), original);
			} else {
				assert.doesNotMatch(error.message, /backup/i);
				assert.match(error.message, /remove paotui's entries from this file and retry/);
			}
			return true;
		});
		assert.equal(read(file), edited);
	}
	write(file, installed);
	invoke(["uninstall", "omp"]);
	assert.equal(existsSync(file), existing);
	if (existing) assert.equal(read(file), original);
});

for (const first of ["A", "B"]) test(`OMP keeps the shared store after owner ${first} uninstalls`, t => {
	const { env, configs, temp, launcher, invoke } = scratch(t);
	const { plugins } = configs.omp;
	const manifest = path.join(plugins, "package.json");
	const oldManifest = '{"dependencies":{"unrelated":"1.0.0"}}\n';
	write(manifest, oldManifest);
	const names = ["A", "B"];
	for (const name of names) {
		env.PI_CODING_AGENT_DIR = path.join(temp, name);
		invoke(["install", "omp"]);
	}
	const last = names.find(name => name !== first);
	env.PI_CODING_AGENT_DIR = path.join(temp, first);
	invoke(["uninstall", "omp"]);
	const server = path.join(temp, last, "mcp.json");
	assert.deepEqual(parse(server).mcpServers.paotui.args, [launcher]);
	const installedPackage = parse(path.join(plugins, "node_modules", "paotui", "package.json"));
	assert.equal(installedPackage.name, "paotui");
	assert.deepEqual(installedPackage.omp, {});
	assert.ok(!existsSync(path.join(temp, first, "mcp.json")));
	env.PI_CODING_AGENT_DIR = path.join(temp, last);
	invoke(["uninstall", "omp"]);
	assert.equal(read(manifest), oldManifest);
	assert.ok(!existsSync(path.join(plugins, "node_modules", "paotui", "package.json")));
	assert.ok(!existsSync(server));
});

test("OpenCode uninstall recognises an explicit alias of the implicit config", t => {
	const { env, configs, temp, invoke } = scratch(t);
	const { dir, file } = configs.opencode;
	delete env.OPENCODE_CONFIG_DIR;
	const original = '// Keep this comment.\n{"mcp":{"review":{"type":"remote","url":"http://127.0.0.1:9"}}}\n';
	write(file, original);
	const alias = path.join(temp, "Config Alias");
	symlinkSync(dir, alias, "junction");
	invoke(["install", "opencode"]);
	env.OPENCODE_CONFIG = path.join(alias, path.basename(file));
	assert.match(invoke(["uninstall", "opencode"])[0], /uninstalled; restored managed edits/);
	assert.equal(read(file), original);
	invoke(["install", "opencode"]);
	delete env.OPENCODE_CONFIG;
	assert.match(invoke(["uninstall", "opencode"])[0], /uninstalled; restored managed edits/);
	assert.equal(read(file), original);
});

const legacyTakeoverRule = [
	"---",
	"name: takeover-proof",
	"description: Verify the target before input that takes over the desktop.",
	"condition: '^\\s*\\{[\\s\\S]*\"(?:target|ref|takeover)\"\\s*:|\\bmcp__paotui__?(?:click|element_click|element_press|press_keys|type_text)\\b'",
	"scope: tool:mcp__paotui_click,tool:mcp__paotui_element_click,tool:mcp__paotui_element_press,tool:mcp__paotui_press_keys,tool:mcp__paotui_type_text,tool:bash,tool:eval",
	"---", "",
	"**TL;DR:** Before taking over input, identify the intended window and verify that its current state supports the action.",
	"", "**Next:**",
	"1. agent — Read the window and target again if the evidence is stale.",
	"2. agent — Verify the result after input before reporting success.", "",
].join("\n");

test("OMP replaces the unchanged private legacy rule and keeps unrelated user policy", t => {
	const { configs, invoke, launcher } = scratch(t);
	invoke(["install", "omp"]);
	const store = path.join(configs.omp.plugins, "node_modules", "paotui");
	const old = path.join(store, "rules", "takeover-proof.md");
	const custom = path.join(store, "rules", "custom.md");
	write(old, win(legacyTakeoverRule));
	write(custom, "User policy stays.\n");
	invoke(["install", "omp"]);
	assert.equal(existsSync(old), false);
	assert.equal(read(custom), "User policy stays.\n");
	assert.deepEqual(parse(configs.omp.file).mcpServers.paotui.args, [launcher]);
	invoke(["uninstall", "omp"]);
	assert.equal(read(custom), "User policy stays.\n");
});

for (const location of ["shared", "host"]) test(`OMP refuses an edited ${location} legacy rule before any host writes`, t => {
	const { configs, root, invoke, temp, env, launcher } = scratch(t);
	invoke(["install", "omp"]);
	const before = read(configs.omp.file);
	const store = location === "shared" ? path.join(root, "packages", "omp", "paotui") : path.join(configs.omp.plugins, "node_modules", "paotui");
	const file = path.join(store, "rules", "takeover-proof.md");
	const edited = legacyTakeoverRule + "\nUser requires explicit consent.\n";
	write(file, edited);
	assert.throws(() => invoke(["install", "omp"], newerSource(temp, "99.0.0")), /preserve it under a different rule name and rerun install/);
	assert.equal(read(file), edited);
	assert.equal(read(configs.omp.file), before);
	assert.equal(probeVersion(launcher, env), parse(path.join(checkout, "package.json")).version);
});

for (const edited of [false, true]) test(`OMP upgrade ${edited ? "preserves an edited" : "removes its managed"} retired store verifier`, t => {
	const { configs, root, invoke, launcher, env } = scratch(t);
	invoke(["install", "omp"]);
	const store = path.join(configs.omp.plugins, "node_modules", "paotui");
	const stateDir = readdirSync(path.join(root, "hosts")).find(name => name.startsWith("omp-store-"));
	const state = path.join(root, "hosts", stateDir, "files.json");
	const history = JSON.parse(read(state));
	const names = ["omp-extension.mjs", "verification.mjs"];
	for (const name of names) {
		const file = path.join(store, name);
		const generated = `// Previous managed ${name}\n`;
		write(file, generated);
		history.push([file, { before: null, after: generated }]);
	}
	write(state, JSON.stringify(history));
	const before = read(configs.omp.file);
	if (edited) {
		write(path.join(store, names[0]), "// User policy\n");
		assert.throws(() => invoke(["install", "omp"]), /preserve it elsewhere and rerun install/);
		assert.equal(read(path.join(store, names[0])), "// User policy\n");
		assert.ok(existsSync(path.join(store, names[1])));
		assert.equal(read(configs.omp.file), before);
		assert.equal(probeVersion(launcher, env), parse(path.join(checkout, "package.json")).version);
	} else {
		invoke(["install", "omp"]);
		for (const name of names) assert.equal(existsSync(path.join(store, name)), false);
		assert.deepEqual(parse(configs.omp.file).mcpServers.paotui.args, [launcher]);
		assert.equal(parse(path.join(store, "package.json")).omp?.extensions, undefined);
	}
});
