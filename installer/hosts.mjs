import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
	claudeInheritedBinding, claudeOptionEnv, claudeOptionTag, isConfigured, settingEnvNames, settingSpecs,
} from "../server/settings.mjs";
import { claudeRegistry } from "./claude-cli.mjs";
import { configComments, editConfig, readConfig } from "./config-text.mjs";
import { directoryIdentity, json, keyFor, physicalPath } from "./files.mjs";

const description = "Inspect and act on desktop windows with paotui. Read before using desktop tools.";
const codexMarket = "paotui-local";
const codexPlugin = `paotui@${codexMarket}`;
const codexComputer = ["computer-use@openai-bundled", "unified-computer-use@openai-bundled"];
const ompRules = ["prefer-paotui", "screenshots-last"];
const executables = { claude: ["claude"], agy: ["agy", "antigravity"], codex: ["codex"], omp: ["omp"], opencode: ["opencode2", "opencode"], hermes: ["hermes"] };
const firstFile = (...files) => files.find(existsSync) ?? files[0];
const skill = guidance => `---\nname: paotui\ndescription: ${description}\n---\n\n${guidance}`;
const put = (keys, value) => [keys, value];
const add = (keys, value) => [keys, value, "add"];
const del = keys => [keys, undefined, "delete"];

export function configRoots(env, home) {
	const claude = physicalPath(path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")));
	const agy = path.resolve(env.AGY_CONFIG_DIR || path.join(env.GEMINI_CLI_HOME || home, ".gemini", "config"));
	const codex = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
	const ompBase = path.join(home, env.PI_CONFIG_DIR || ".omp");
	const profile = (env.OMP_PROFILE ?? env.PI_PROFILE ?? "").trim();
	if (profile && /[/\\]|^\.{1,2}$/.test(profile)) throw new Error("OMP_PROFILE must name a profile, not a path");
	const ompProfile = profile && profile !== "default" ? path.join(ompBase, "profiles", profile) : ompBase;
	const omp = ompProfile !== ompBase ? path.join(ompProfile, "agent") : path.resolve(env.PI_CODING_AGENT_DIR || path.join(ompBase, "agent"));
	const opencode = path.resolve(env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode"));
	const opencodeFile = physicalPath(path.resolve(env.OPENCODE_CONFIG ||
		firstFile(path.join(opencode, "opencode.jsonc"), path.join(opencode, "opencode.json"))));
	const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
	const hermesDefault = path.join(local, `hermes${env.HERMES_DATA_DIR_SUFFIX ?? ""}`);
	const hermes = path.resolve(env.HERMES_HOME || hermesDefault);
	return {
		claude: { dir: claude, anchor: claude, file: path.join(env.CLAUDE_CONFIG_DIR ? claude : home, ".claude.json") },
		agy: { dir: agy, anchor: agy, file: path.join(agy, "mcp_config.json"),
			data: path.resolve(env.GEMINI_CLI_HOME || home, ".gemini", "antigravity-cli", "plugin_data", "paotui") },
		codex: { dir: codex, anchor: codex, file: path.join(codex, "config.toml") },
		omp: { dir: omp, anchor: physicalPath(omp), file: path.join(omp, "mcp.json"), plugins: physicalPath(path.join(ompProfile, "plugins")) },
		opencode: { dir: opencode, anchor: opencodeFile, file: opencodeFile },
		hermes: { dir: hermes, anchor: hermes, file: path.join(hermes, "config.yaml") },
	};
}

export function hostExecutable(name, env) {
	const extensions = (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
	for (const dir of (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean))
		for (const command of executables[name])
			for (const ext of extensions) {
				const file = path.resolve(dir.replace(/^"|"$/g, ""), command + ext);
				if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
			}
}

export function isInstalled(name, config, env) {
	if (name !== "claude" && (existsSync(config.dir) || existsSync(config.file))) return true;
	return hostExecutable(name, env) !== undefined;
}

const stdio = ctx => ({ command: ctx.node, args: [ctx.launcher] });
const stdioFields = (server, ctx) => Object.entries(stdio(ctx)).map(([key, value]) => put([...server, key], value));
const dropFields = (server, existing, ...keys) => keys.filter(key => Object.hasOwn(existing, key)).map(key => del([...server, key]));
const paotuiServer = ["mcpServers", "paotui"];
const claudeSkills = "paotui@skills-dir";
const claudePreference = ["enabledPlugins", claudeSkills];
const isClaudeDestination = name => name.toLowerCase() === "paotui";
const claudeManifest = plugin => path.join(plugin, ".claude-plugin", "plugin.json");
const claudeGuide = plugin => path.join(plugin, "skills", "paotui", "SKILL.md");
const claudeRule = dir => path.join(dir, "rules", "paotui.md");
const claudeServer = config => config.mcpServers?.paotui;
const claudeEnvPath = name => [...paotuiServer, "env", name];

function claudeOwnedManifest(plan, plugin) {
	const identity = directoryIdentity(plugin);
	if (identity === undefined) return;
	for (const [file, history] of plan.history) {
		if (history.directory !== identity) continue;
		const before = readConfig("json", history.before);
		if (before.name !== undefined || typeof before.mcpServers === "string" || Array.isArray(before.mcpServers) || claudeServer(before) !== undefined) continue;
		const after = readConfig("json", history.after);
		if (after.name === "paotui" && claudeServer(after) !== undefined) return { file, history };
	}
}

function claudeHistoryPath(plan, current, recorded) {
	if (!plan.history.has(recorded)) return current;
	if (physicalPath(current) === physicalPath(recorded)) return recorded;
	// The directory identity already matched; its old spelling may no longer resolve.
	plan.history.set(current, plan.history.get(recorded));
	plan.history.delete(recorded);
	plan.historyChanged = true;
	return current;
}

function claudeSkillsEntries(skills) {
	try {
		return readdirSync(skills, { withFileTypes: true });
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return [];
	}
}

function claudeDestination(plan, dir) {
	const skills = path.join(dir, "skills");
	const entries = claudeSkillsEntries(skills);
	const occupied = [];
	let plugin = path.join(skills, "paotui"), owner;
	for (const entry of entries) {
		if (!isClaudeDestination(entry.name)) continue;
		const directory = path.join(skills, entry.name);
		const record = claudeOwnedManifest(plan, directory);
		if (record) {
			plugin = directory;
			owner = record;
		} else occupied.push(directory);
	}
	let manifestPath = claudeManifest(plugin), guidePath = claudeGuide(plugin);
	if (owner) {
		manifestPath = claudeHistoryPath(plan, manifestPath, owner.file);
		guidePath = claudeHistoryPath(plan, guidePath, claudeGuide(path.dirname(path.dirname(owner.file))));
	}
	return { skills, entries, occupied, plugin, manifestPath, guidePath, owned: owner?.history };
}

function claudeOwnedDirectories(plugin) {
	const guide = path.dirname(claudeGuide(plugin));
	return [path.dirname(claudeManifest(plugin)), guide, path.dirname(guide), plugin];
}

const claudeMcpFile = plugin => path.join(plugin, ".mcp.json");
const claudeMcpServers = config => config && Object.hasOwn(config, "mcpServers") ? config.mcpServers : config;
const claudeMcpDefinitions = ({ mcpServers }) => Array.isArray(mcpServers) ? mcpServers : [mcpServers];

function* claudeMcpDeclarations(plan, plugin, file, manifest) {
	let references;
	for (const definition of claudeMcpDefinitions(manifest)) {
		if (typeof definition !== "string") {
			// Inline maps already use server names as keys, including "mcpServers".
			if (definition) yield [file, "inline", definition];
			continue;
		}
		const source = path.resolve(plugin, definition);
		if (references?.has(source)) continue;
		(references ??= new Set()).add(source);
		yield [source, "reference", claudeMcpServers(plan.value(source, "json"))];
	}
	const local = claudeMcpFile(plugin);
	if (!references?.has(local)) yield [local, "local", claudeMcpServers(plan.value(local, "json"))];
}

function claudePluginMcpSources(plan, plugin, file, manifest) {
	const sources = new Map();
	for (const [source, kind, servers] of claudeMcpDeclarations(plan, plugin, file, manifest)) {
		if (servers?.paotui !== undefined) sources.set(source, kind === "reference");
	}
	return sources;
}

function refuseClaude(conflicts, command = "install") {
	if (!conflicts.length) return;
	const sources = new Set(), remedies = new Set(), blocked = [];
	for (const [source, remedy, reason] of conflicts) {
		if (reason) blocked.push(`${source}: ${reason}`);
		else sources.add(source);
		remedies.add(remedy);
	}
	if (sources.size) blocked.unshift(`${[...sources].join(", ")}: paotui registration outside the installer`);
	const recovery = remedies.size > 1 ? "complete all of these removals: " : "";
	throw new Error(`${blocked.join("; ")}; ${recovery}${[...remedies].join("; ")}, then rerun ${command}`);
}

function claudeSource(source, referenced, manifest) {
	return referenced ? `${source} (referenced by "${manifest}")` : source;
}

function collectClaudeOccupied(plan, occupied, conflicts) {
	for (const plugin of occupied) {
		const file = claudeManifest(plugin);
		let reason = "Claude skills destination not created by the installer";
		if (existsSync(file)) {
			const declarations = new Set([`"${file}"`]);
			const local = claudeMcpFile(plugin);
			if (existsSync(local)) declarations.add(`"${local}"`);
			try {
				for (const definition of claudeMcpDefinitions(plan.value(file, "json"))) {
					if (typeof definition === "string") declarations.add(claudeSource(`"${path.resolve(plugin, definition)}"`, true, file));
				}
			} catch (error) {
				declarations.add(`could not inspect the manifest (${error.message})`);
			}
			reason += `; plugin declaration files: ${[...declarations].join(", ")}`;
		}
		conflicts.push([plugin, `move "${plugin}" outside "${path.dirname(plugin)}"`, reason]);
	}
}

function collectClaudeSkills(plan, skills, entries, managedPlugin, conflicts) {
	for (const entry of entries) {
		if (isClaudeDestination(entry.name)) continue;
		const plugin = path.join(skills, entry.name);
		if (!entry.isDirectory() && !(entry.isSymbolicLink() && statSync(plugin, { throwIfNoEntry: false })?.isDirectory())) continue;
		if (managedPlugin && physicalPath(plugin) === managedPlugin) continue;
		const file = claudeManifest(plugin);
		if (plan.file(file).after === null) continue;
		const manifest = plan.value(file, "json");
		const sources = claudePluginMcpSources(plan, plugin, file, manifest);
		const foreignPlugin = manifest.name === "paotui";
		if (!foreignPlugin && !sources.size) continue;
		let remedy = `move "${plugin}" outside "${skills}"`;
		for (const referenced of sources.values()) {
			if (!referenced) continue;
			remedy += " to remove the active manifest reference and its server together";
			break;
		}
		if (foreignPlugin) conflicts.push([file, remedy]);
		for (const [source, referenced] of sources) conflicts.push([claudeSource(source, referenced, file), remedy]);
	}
}

function collectClaudePluginInventory(plan, dir, plugins, conflicts) {
	const registry = claudeRegistry(dir);
	for (const { id, scope, installPath, projectPath, mcpServers } of plugins) {
		const file = installPath && path.join(installPath, ".claude-plugin", "plugin.json");
		const sources = file && claudePluginMcpSources(plan, installPath, file, plan.value(file, "json"));
		if (!id.startsWith("paotui@") && id !== "paotui" && mcpServers?.paotui === undefined && !sources?.size) continue;
		const scoped = scope === "local" || scope === "project";
		const from = scoped && projectPath ? `from "${path.normalize(projectPath)}", ` : "";
		const removal = scope === "managed" ? `ask your Claude administrator to remove "${id}"`
			: `${from}run claude plugin uninstall "${id}" --scope ${scoped ? scope : "user"}`;
		conflicts.push([registry, removal]);
		if (sources) for (const [source, referenced] of sources) conflicts.push([claudeSource(source, referenced, file), removal]);
	}
}

function collectClaudeOwnedServer(plan, plugin, file, manifest, conflicts, uninstall = false) {
	const inspectSiblings = uninstall && plan.file(file).after !== null;
	let referencedPaotui, siblings;
	for (const [source, kind, servers] of claudeMcpDeclarations(plan, plugin, file, manifest)) {
		if (kind !== "inline" && servers?.paotui !== undefined) {
			if (kind === "reference") (referencedPaotui ??= []).push(claudeSource(source, true, file));
			else conflicts.push([source, `remove the paotui MCP entry from "${source}"`]);
		}
		if (!inspectSiblings || !servers) continue;
		let names;
		for (const [name, server] of Object.entries(servers)) {
			if (name === "paotui" || !server || typeof server !== "object" || Array.isArray(server)) continue;
			(names ??= []).push(JSON.stringify(name));
		}
		if (names) (siblings ??= []).push(`${names.join(", ")} from "${source}"`);
	}
	const restore = typeof manifest.mcpServers === "string" || Array.isArray(manifest.mcpServers);
	if (!siblings && !referencedPaotui && !restore) return;
	const recovery = [
		siblings && `move ${siblings.join(", ")} into ${siblings.length === 1 ? "a separate Claude plugin" : "one or more separate Claude plugins"}`,
		referencedPaotui && "remove the referenced paotui MCP entries",
		restore && `restore the installer-managed inline MCP definition in "${file}" from the recorded "after" in "${plan.stateFile}"`,
	].filter(Boolean).join(", then ");
	if (referencedPaotui) conflicts.push([referencedPaotui.join(", "), recovery]);
	else if (!siblings) conflicts.push([file, recovery]);
	if (siblings) conflicts.push([file, recovery, "uninstall would disable sibling Claude MCP servers"]);
}

export function checkClaudeInstall(plan, { dir, file }, cwd, plugins) {
	const conflicts = [];
	const config = plan.value(file, "json");
	if (claudeServer(config) !== undefined) conflicts.push([file, "run claude mcp remove paotui -s user"]);
	const projects = new Set([path.resolve(cwd)]);
	for (const [project, settings] of Object.entries(config.projects ?? {})) {
		if (!path.isAbsolute(project) || !statSync(project, { throwIfNoEntry: false })?.isDirectory()) continue;
		const directory = path.normalize(project);
		if (claudeServer(settings ?? {}) !== undefined)
			conflicts.push([file, `from "${directory}", run claude mcp remove paotui -s local`]);
		projects.add(directory);
	}
	const checked = new Set();
	for (const project of projects) {
		for (let directory = project; !checked.has(directory.toLowerCase()); directory = path.dirname(directory)) {
			checked.add(directory.toLowerCase());
			const source = path.join(directory, ".mcp.json");
			if (claudeServer(plan.value(source, "json")) !== undefined)
				conflicts.push([source, `from "${directory}", run claude mcp remove paotui -s project`]);
		}
	}
	const { skills, entries, occupied, plugin, manifestPath, guidePath, owned } = claudeDestination(plan, dir);
	const manifest = owned ? plan.value(manifestPath, "json") : {};
	collectClaudeSkills(plan, skills, entries, owned && physicalPath(plugin), conflicts);
	collectClaudePluginInventory(plan, dir, plugins, conflicts);
	if (owned) collectClaudeOwnedServer(plan, plugin, manifestPath, manifest, conflicts);
	collectClaudeOccupied(plan, occupied, conflicts);
	refuseClaude(conflicts);
	if (owned) {
		const server = claudeServer(manifest);
		if (server !== undefined) {
			rebaseClaudeEnv(plan, manifestPath, server, owned);
			if (!isDeepStrictEqual(server, claudeServer(readConfig("json", plan.history.get(manifestPath).after))))
				throw new Error(`${manifestPath}: the installer-managed paotui MCP registration has overlapping edits; undo those edits and rerun install`);
		}
	}
	return { plugin, manifestPath, guidePath, manifest, owned };
}

function claudeEnvEdits(env, previous) {
	const edits = [];
	for (const [key, [parse]] of Object.entries(settingSpecs)) {
		const literal = value => isConfigured(value) && parse(value) !== undefined;
		for (const name of settingEnvNames(key)) {
			const value = env?.[name], before = previous?.[name];
			if (value === before) continue;
			if (literal(value)) edits.push([name, value]);
			else if (literal(before) && (value === undefined || value === claudeInheritedBinding(name))) edits.push([name, value]);
		}
	}
	return edits;
}

function rebaseClaudeEnv(plan, file, server, history) {
	const env = server?.env;
	const installed = claudeServer(readConfig("json", history.after))?.env;
	const changes = claudeEnvEdits(env, installed).map(([name, value]) =>
		value === undefined ? del(claudeEnvPath(name)) : put(claudeEnvPath(name), value));
	// All other edits remain subject to the registration overlap check.
	if (changes.length) plan.history.set(file, { ...history, after: editConfig("json", history.after, changes) });
}

function claudeOnlyPreference({ before, after }) {
	const withoutPreference = text => {
		const value = readConfig("json", text);
		const enabled = value.enabledPlugins;
		if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) {
			delete enabled[claudeSkills];
			if (!Object.keys(enabled).length) delete value.enabledPlugins;
		}
		return Object.keys(value).length ? value : null;
	};
	return isDeepStrictEqual(withoutPreference(before), withoutPreference(after));
}

export function finishClaudeUninstall(plan, { dir }) {
	const { plugin, manifestPath: file, guidePath, owned } = claudeDestination(plan, dir);
	if (!owned) return [];
	const manifest = plan.value(file, "json");
	const conflicts = [];
	collectClaudeOwnedServer(plan, plugin, file, manifest, conflicts, true);
	refuseClaude(conflicts, "uninstall");
	if (claudeServer(manifest) !== undefined) rebaseClaudeEnv(plan, file, claudeServer(manifest), owned);
	const settings = path.join(dir, "settings.json");
	const reversible = new Set([file, guidePath, claudeRule(dir)]);
	if (plan.history.has(settings) && claudeOnlyPreference(plan.history.get(settings))) reversible.add(settings);
	const retained = [];
	for (const [target, history] of plan.history) {
		if (reversible.has(target)) continue;
		retained.push([target, history]);
		plan.history.delete(target);
	}
	const entries = plan.finish(true);
	for (const entry of entries) {
		if (entry.file === plan.stateFile) {
			if (retained.length) entry.after = json(retained);
			entry.prune = { paths: claudeOwnedDirectories(plugin), identity: owned.directory };
		}
		// An upgrade can rebase `before` to an empty object; only an original file has a backup.
		if ((entry.file !== file && entry.file !== settings) || entry.after === null || plan.history.get(entry.file).backup !== undefined) continue;
		const hasLaterEdits = Object.keys(readConfig("json", entry.after)).length || configComments("json", entry.after).length;
		if (entry.file === file && hasLaterEdits)
			throw new Error(`${file}: uninstall would leave later edits in an incomplete Claude plugin manifest; move those edits to unmanaged Claude configuration and rerun uninstall`);
		if (!hasLaterEdits) entry.after = null;
	}
	return entries;
}

function claudeOptionChanges(changes, userConfig, template, existing, installed) {
	for (const [key, spec] of Object.entries(userConfig)) {
		const numeric = spec.type === "number";
		const previous = installed?.userConfig?.[key];
		const [name, alias] = settingEnvNames(key);
		const option = claudeOptionEnv(key);
		// Claude expands defaults too; use values that reset to the shared policy.
		changes.push(put(["userConfig", key], {
			...spec, default: previous?.default ?? (numeric ? -1 : "saved"),
			...(numeric && { min: -1, description: `${spec.description} Use -1 to use the inherited or shared setting.` }),
			...(spec.options ? { options: ["saved", ...spec.options] } : {}),
		}));
		const initialise = existing === undefined || previous === undefined;
		if (initialise || existing.env?.[option]?.startsWith(claudeOptionTag)) {
			for (const key of [name, alias]) {
				if (existing?.env?.[key] === undefined) changes.push(put(claudeEnvPath(key), claudeInheritedBinding(key)));
			}
		}
		if (initialise && existing?.env?.[option] === undefined)
			changes.push(put(claudeEnvPath(option), `${claudeOptionTag}${template[name]}`));
	}
}

const conflictingRegistration = (file, plugin) => new Error(
	`${file}: direct paotui and ${plugin} use different MCP permission namespaces; remove the unwanted registration and rerun install`,
);
const manifest = ctx => ({ name: "paotui", version: ctx.version, description });
const marketRoot = ctx => path.join(ctx.root, "packages", "codex");
const ompPackage = ctx => path.join(ctx.root, "packages", "omp", "paotui");
const opencodePackage = ctx => path.join(ctx.root, "packages", "opencode", "paotui");

function codexPackage(plan, dir, ctx) {
	plan.text(path.join(dir, ".codex-plugin", "plugin.json"), json({ ...manifest(ctx), skills: "./skills/" }));
	plan.text(path.join(dir, "skills", "paotui", "SKILL.md"), skill(ctx.guidance));
}

function retireTakeoverRule(plan, file) {
	const current = plan.file(file).before.text;
	if (current === null) return;
	const history = plan.history.get(file);
	if (keyFor(current.replaceAll("\r\n", "\n")) !== "80f0282b68eb3a400bb4dfc8" || history && (current !== history.after || history.before !== null))
		throw new Error(`${file}: the old takeover rule contains edited or unmanaged policy; preserve it under a different rule name and rerun install`);
	plan.text(file, null);
}

function ompPackageFiles(ctx) {
	return [
		["package.json", json({ ...manifest(ctx), private: true, omp: {} })],
		[path.join("skills", "paotui", "SKILL.md"), skill(ctx.guidance)],
		...ompRules.map(rule => {
			const file = `${rule}.md`;
			return [path.join("rules", file), readFileSync(path.join(ctx.source, "installer", "omp-rules", file), "utf8").replaceAll("\r\n", "\n")];
		}),
	];
}

// Exact generated payloads shipped in paotui 0.13.0; shared files had no history.
const retiredOmpFiles = {
	"omp-extension.mjs": "5695095fcab70307f8970d851aab0f895d2baf020b85578fa00cb5d72024ddf5",
	"verification.mjs": "b68ba0c4db39fc76ca288081f6cffefdebdd6e6b8b47d283656e81d240a2cacf",
};
function retireOmpVerification(plan, dir) {
	for (const [name, releasedHash] of Object.entries(retiredOmpFiles)) {
		const file = path.join(dir, name);
		const text = plan.file(file).before.text;
		if (text === null) continue;
		const history = plan.history.get(file);
		const managed = history?.before === null && text === history.after;
		if (!managed && createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex") !== releasedHash)
			throw new Error(`${file}: the retired verification extension contains edited or unmanaged code; preserve it elsewhere and rerun install`);
		plan.text(file, null);
	}
}

export function sharedPackages(plan, ctx) {
	plan.text(path.join(ctx.root, "rules", "AGENTS.md"), ctx.guidance);
	const market = marketRoot(ctx);
	plan.text(path.join(market, ".agents", "plugins", "marketplace.json"), json({
		name: codexMarket,
		interface: { displayName: "paotui local" },
		plugins: [{ name: "paotui", source: { source: "local", path: "./plugins/paotui" }, policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Productivity" }],
	}));
	codexPackage(plan, path.join(market, "plugins", "paotui"), ctx);
	for (const [file, text] of ctx.ompFiles) plan.text(path.join(ompPackage(ctx), file), text);
	retireOmpVerification(plan, ompPackage(ctx));
	retireTakeoverRule(plan, path.join(ompPackage(ctx), "rules", "takeover-proof.md"));
	const open = opencodePackage(ctx);
	plan.text(path.join(open, "package.json"), json({
		// Older V1 versions load the package root as a function.
		// Newer V1 and V2 select the server entry.
		...manifest(ctx), private: true, type: "module", main: "./index.js",
		exports: { ".": "./index.js", "./server": "./server.js" },
	}));
	for (const file of ["index.js", "server.js"]) {
		plan.text(path.join(open, file), readFileSync(path.join(ctx.source, "installer", "opencode", file), "utf8"));
	}
}

export function preparePackages(ctx) {
	ctx.ompFiles = ompPackageFiles(ctx);
}

export function writeOmpStore(plan, plugins, ctx) {
	const link = path.relative(plugins, ompPackage(ctx)).replaceAll("\\", "/");
	plan.config(path.join(plugins, "package.json"), "json", [put(["dependencies", "paotui"], `file:${link}`)]);
	for (const [name, text] of ctx.ompFiles) plan.text(path.join(plugins, "node_modules", "paotui", name), text);
	retireOmpVerification(plan, path.join(plugins, "node_modules", "paotui"));
	retireTakeoverRule(plan, path.join(plugins, "node_modules", "paotui", "rules", "takeover-proof.md"));
}

const legacyOpenCodeServer = server => server?.type === "local" || server?.type === "remote" || typeof server?.enabled === "boolean";

function openCodeServerPath(config) {
	const mcp = config.mcp ?? {};
	const native = Object.hasOwn(mcp, "servers") && !legacyOpenCodeServer(mcp.servers);
	if (native && mcp.servers?.paotui !== undefined) return ["mcp", "servers", "paotui"];
	if (Object.hasOwn(mcp, "paotui")) return ["mcp", "paotui"];
	// A clean config uses the shape understood by both versions. Retain
	// the shape of an existing collection, including a mixed V2 config.
	return native || !Object.values(mcp).some(legacyOpenCodeServer) && config.plugins !== undefined
		? ["mcp", "servers", "paotui"] : ["mcp", "paotui"];
}

const unsupported = exclusive => exclusive ? ["No built-in desktop toolset toggle for this host"] : [];
const toggle = (key, already) => `${already ? "Already disabled" : "Disabled"}: ${key}`;
function requireAvailable(exclusive, disabled, file) {
	if (exclusive && disabled) throw new Error(`${file}: paotui is disabled; rerun install without --exclusive`);
}

export const hostWriters = {
	claude(plan, config, ctx, exclusive) {
		const { dir, file } = config;
		const { plugin, manifestPath, guidePath, manifest, owned } = checkClaudeInstall(plan, config, ctx.cwd, ctx.claudePlugins);
		const settings = path.join(dir, "settings.json");
		const user = plan.value(settings, "json");
		const existing = claudeServer(manifest);
		const { icon, userConfig, mcpServers, ...claude } = JSON.parse(readFileSync(path.join(ctx.source, ".claude-plugin", "plugin.json"), "utf8"));
		// A user-scope `mcp add-json` cannot retain plugin options or their permission namespace.
		const changes = Object.entries(claude).map(([key, value]) => put([key], value));
		changes.push(...stdioFields(paotuiServer, ctx));
		claudeOptionChanges(changes, userConfig, mcpServers.paotui.env, existing, owned && readConfig("json", owned.after));
		const preference = user.enabledPlugins?.[claudeSkills];
		if (!owned) {
			ctx.collectSettings?.(undefined, file);
			const data = path.join(dir, "plugins", "data");
			if (preference === undefined || user.enabledPlugins?.["paotui@paotui"] !== undefined)
				ctx.collectSettings?.({ CLAUDE_PLUGIN_DATA: path.join(data, "paotui-paotui") }, settings);
			if (preference !== undefined || user.pluginConfigs?.[claudeSkills])
				ctx.collectSettings?.({ CLAUDE_PLUGIN_DATA: path.join(data, "paotui-skills-dir") }, settings);
		}
		const preferences = preference === undefined && !owned && !plan.history.has(settings) ? [put(claudePreference, true)] : [];
		if (preferences.length || plan.history.has(settings)) plan.config(settings, "json", preferences, [claudePreference]);
		plan.config(manifestPath, "json", changes);
		if (!owned) plan.directoryClaim = { paths: claudeOwnedDirectories(plugin), file: manifestPath };
		plan.text(guidePath, skill(ctx.guidance));
		plan.text(claudeRule(dir), ctx.guidance);
		return unsupported(exclusive);
	},

	agy(plan, { dir, file, data }, ctx, exclusive) {
		const plugin = path.join(dir, "plugins", "paotui");
		const mcp = path.join(plugin, "mcp_config.json");
		const direct = plan.value(file, "json").mcpServers?.paotui;
		const bundled = plan.value(mcp, "json").mcpServers?.paotui;
		if (direct !== undefined && bundled !== undefined) throw conflictingRegistration(file, mcp);
		const existing = direct ?? bundled ?? {};
		const changes = [
			...stdioFields(paotuiServer, ctx),
			...dropFields(paotuiServer, existing, "type", "serverUrl", "url", "httpUrl", "headers", "authProviderType", "oauth"),
		];
		ctx.collectSettings?.(direct?.env, file);
		if (direct === undefined) ctx.collectSettings?.({ PLUGIN_DATA: data, ...bundled?.env }, mcp);
		plan.config(direct === undefined ? mcp : file, "json", changes, [[...paotuiServer, "disabled"]]);
		const { logo, disabled, ...agy } = JSON.parse(readFileSync(path.join(ctx.source, "plugin.json"), "utf8"));
		plan.config(path.join(plugin, "plugin.json"), "json", Object.entries(agy).map(([key, value]) => put([key], value)));
		plan.text(path.join(plugin, "rules", "AGENTS.md"), ctx.guidance);
		return unsupported(exclusive);
	},

	codex(plan, { dir, file }, ctx, exclusive) {
		// Codex loads plugin skills from its local marketplace cache. Its MCP list
		// reads the user config, so keep the server there (not duplicated in the plugin).
		codexPackage(plan, path.join(dir, "plugins", "cache", codexMarket, "paotui", ctx.version), ctx);
		const config = plan.value(file, "toml");
		const server = ["mcp_servers", "paotui"];
		const existing = config.mcp_servers?.paotui ?? {};
		requireAvailable(exclusive, existing.enabled === false, file);
		ctx.collectSettings?.(existing.env, file);
		const changes = [
			...stdioFields(server, ctx),
			put(["marketplaces", codexMarket, "source_type"], "local"), put(["marketplaces", codexMarket, "source"], marketRoot(ctx)),
		];
		changes.push(...dropFields(server, existing, "url", "bearer_token_env_var", "http_headers", "env_http_headers"));
		const pluginEnabled = ["plugins", codexPlugin, "enabled"];
		if (config.plugins?.[codexPlugin]?.enabled === undefined && !plan.history.has(file)) changes.push(put(pluginEnabled, true));
		if (exclusive) for (const plugin of codexComputer) changes.push(put(["plugins", plugin, "enabled"], false));
		plan.config(file, "toml", changes, [[...server, "enabled"], pluginEnabled]);
		return exclusive ? codexComputer.map(id => toggle(id, config.plugins?.[id]?.enabled === false)) : [];
	},

	omp(plan, { dir, file }, ctx, exclusive) {
		const server = paotuiServer;
		const mcp = plan.value(file, "json");
		const existing = mcp.mcpServers?.paotui ?? {};
		requireAvailable(exclusive, existing.enabled === false || mcp.disabledServers?.includes("paotui"), file);
		ctx.collectSettings?.(existing.env, file);
		const changes = [
			put([...server, "type"], "stdio"), ...stdioFields(server, ctx),
			...dropFields(server, existing, "url", "headers", "auth", "oauth"),
		];
		plan.config(file, "json", changes, [[...server, "enabled"]]);
		if (!exclusive) return [];
		const yaml = firstFile(path.join(dir, "config.yml"), path.join(dir, "config.yaml"));
		const settings = path.join(dir, "settings.json");
		const fileFormat = !existsSync(yaml) && existsSync(settings) ? "json" : "yaml";
		const configFile = fileFormat === "yaml" ? yaml : settings;
		const config = plan.value(configFile, fileFormat);
		plan.config(configFile, fileFormat, [put(["computer", "enabled"], false)]);
		return [toggle("computer.enabled", config.computer?.enabled === false)];
	},

	opencode(plan, { file }, ctx, exclusive) {
		const config = plan.value(file, "json");
		const server = openCodeServerPath(config);
		const existing = server.reduce((value, key) => value?.[key], config) ?? {};
		const legacy = server.length === 2;
		requireAvailable(exclusive, existing.enabled === false || existing.disabled === true, file);
		const plugins = config.plugins !== undefined || config.plugin === undefined && !legacy ? "plugins" : "plugin";
		ctx.collectSettings?.(existing.environment, file);
		const changes = [
			put([...server, "type"], "local"),
			put([...server, "command"], [ctx.node, ctx.launcher]),
			...dropFields(server, existing, "url", "headers", "oauth"),
			add([plugins], pathToFileURL(opencodePackage(ctx)).href),
		];
		plan.config(file, "json", changes, [[...server, "enabled"], [...server, "disabled"]]);
		return unsupported(exclusive);
	},

	hermes(plan, { dir, file }, ctx, exclusive) {
		const plugin = path.join(dir, "plugins", "paotui");
		plan.text(path.join(plugin, "plugin.yaml"), `name: paotui\nversion: ${JSON.stringify(ctx.version)}\ndescription: ${JSON.stringify(description)}\n`);
		plan.text(path.join(plugin, "__init__.py"), readFileSync(path.join(ctx.source, "installer", "hermes.py"), "utf8"));
		plan.text(path.join(plugin, "skills", "paotui", "SKILL.md"), skill(ctx.guidance));
		const config = plan.value(file, "yaml");
		const server = ["mcp_servers", "paotui"];
		const existing = config.mcp_servers?.paotui ?? {};
		requireAvailable(exclusive, existing.enabled === false, file);
		ctx.collectSettings?.(existing.env, file);
		const changes = stdioFields(server, ctx);
		if (!config.plugins?.disabled?.includes("paotui") && !plan.history.has(file)) changes.push(add(["plugins", "enabled"], "paotui"));
		// Hermes dispatches URL before command. Do not silently leave the old remote server active.
		if (Object.hasOwn(existing, "url")) changes.push(del([...server, "url"]));
		if (exclusive) changes.push(add(["agent", "disabled_toolsets"], "computer_use"));
		plan.config(file, "yaml", changes, [[...server, "enabled"]]);
		const disabled = config.agent?.disabled_toolsets;
		return exclusive ? [toggle("computer_use (all platforms)", (Array.isArray(disabled) ? disabled : String(disabled ?? "").split(",").map(item => item.trim())).includes("computer_use"))] : [];
	},
};
