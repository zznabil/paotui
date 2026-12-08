import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBundledAddon, unsupportedHost } from "../server/platform.mjs";
import { NATIVE_VERSION } from "../server/native.mjs";
import { listClaudePlugins } from "./claude-cli.mjs";
import { applyFiles, FilePlan, json, keyFor } from "./files.mjs";
import { checkClaudeInstall, configRoots, finishClaudeUninstall, hostExecutable, hostWriters, isInstalled, preparePackages, sharedPackages, writeOmpStore } from "./hosts.mjs";
import { launcherScript } from "./launcher.mjs";
import { collectSettings, migrateSettings } from "./settings.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const hosts = Object.keys(hostWriters);
const usage = version => `paotui ${version}

Usage:
  paotui install [--all | <host>...] [--exclusive]
  paotui uninstall <host>

Hosts: ${hosts.join(", ")}
Without host names, install selects the detected hosts. Claude Code requires
its CLI on PATH. Run install from a newer release to update the shared server.
Restart host sessions to load the update.`;

function parseArgs(args) {
	const [command, ...rest] = args;
	const exclusive = rest.includes("--exclusive");
	const all = rest.includes("--all");
	const names = [...new Set(rest.filter(arg => arg !== "--all" && arg !== "--exclusive"))];
	if (command === "uninstall" && (rest.length !== 1 || all || exclusive)) throw new Error("Uninstall takes exactly one host name");
	if (command !== "install" && command !== "uninstall") throw new Error(`Unknown command: ${command}`);
	if (all && names.length) throw new Error("Choose --all or host names, not both");
	for (const name of names) if (!hosts.includes(name)) throw new Error(`Unknown host: ${name}. Choose ${hosts.join(", ")}`);
	return { command, names, exclusive };
}

function stageRelease(root, source, pkg) {
	const { version, optionalDependencies } = pkg;
	const hash = createHash("sha256").update(version).update(JSON.stringify(optionalDependencies));
	const files = readdirSync(path.join(source, "server")).sort().map(name => {
		const contents = readFileSync(path.join(source, "server", name));
		hash.update(`\0${name}\0${contents.length}\0`).update(contents);
		return [name, contents];
	});
	const release = `${version}-${hash.digest("hex").slice(0, 16)}`;
	const parent = path.join(root, "versions");
	const target = path.join(parent, release);
	if (!existsSync(target)) {
		mkdirSync(parent, { recursive: true, mode: 0o700 });
		const stage = mkdtempSync(path.join(parent, ".stage-"));
		try {
			mkdirSync(path.join(stage, "server"));
			writeFileSync(path.join(stage, "package.json"), json({ version, private: true, optionalDependencies }));
			for (const [name, contents] of files) writeFileSync(path.join(stage, "server", name), contents);
			renameSync(stage, target);
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	}
	return release;
}

function stageAddon(root, source, leaf, pin) {
	const relative = `native/${process.arch}-${pin}.node`;
	const target = path.join(root, relative);
	if (!existsSync(target)) {
		const addon = findBundledAddon(source, leaf, pin);
		if (!addon) throw new Error(`Missing ${leaf}@${pin}; run npm install in the checkout or use a release archive`);
		mkdirSync(path.dirname(target), { recursive: true });
		const temp = `${target}.${randomUUID()}.tmp`;
		try {
			copyFileSync(addon, temp);
			renameSync(temp, target);
		} finally {
			rmSync(temp, { force: true });
		}
	}
	return relative;
}

function planOmpStore(shared, config, owner, ctx, backups, removing) {
	const dir = path.join(ctx.root, "hosts", `omp-store-${keyFor(config.plugins)}`);
	const registrations = path.join(dir, "registrations.json");
	const owners = new Set(shared.value(registrations, "json").owners ?? []);
	if (removing && !owners.delete(owner)) return [];
	if (!removing) owners.add(owner);
	shared.text(registrations, owners.size ? json({ owners: [...owners] }) : null);
	if (removing && owners.size) return [];
	const plan = new FilePlan(path.join(dir, "files.json"), path.join(backups, "omp"));
	if (!removing) writeOmpStore(plan, config.plugins, ctx);
	return plan.finish(removing);
}

export function run(args, { env = process.env, log = console.log, source = packageRoot, cwd = process.cwd() } = {}) {
	const pkg = JSON.parse(readFileSync(path.join(source, "package.json"), "utf8"));
	const { version } = pkg;
	if (args.length === 0 || ["--help", "-h", "help"].includes(args[0])) return log(usage(version));
	if (args[0] === "--version") return log(version);
	const unsupported = unsupportedHost();
	if (unsupported) throw new Error(unsupported);
	const { command, names, exclusive } = parseArgs(args);
	const home = env.USERPROFILE || env.HOME || os.homedir();
	const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
	const root = path.resolve(env.PAOTUI_INSTALL_DIR || path.join(local, "paotui"));
	const configs = configRoots(env, home);
	const removing = command === "uninstall";
	const claude = !removing && (!names.length || names.includes("claude")) ? hostExecutable("claude", env) : undefined;
	const selected = names.length ? names.filter(host => host !== "claude" || removing || claude)
		: hosts.filter(host => host === "claude" ? claude : isInstalled(host, configs[host], env));
	if (!removing && names.includes("claude") && !claude) log("claude: not detected (Claude CLI not found on PATH)");
	if (!selected.length) {
		if (names.length) return;
		throw new Error(`No supported hosts detected; install the Claude CLI or choose ${hosts.filter(host => host !== "claude").join(", ")} explicitly`);
	}
	if (removing && !existsSync(root)) return log(`${selected[0]}: no managed installation found`);
	const scopeFor = (host, config) => path.join(root, "hosts", `${host}-${keyFor(config.anchor)}.json`);
	// An unmanaged Claude registration must not even create the shared install directory.
	let claudePlugins;
	if (claude) {
		const config = configs.claude;
		const preflight = new FilePlan(scopeFor("claude", config));
		const settings = preflight.value(path.join(config.dir, "settings.json"), "json");
		claudePlugins = listClaudePlugins(claude, config.dir, settings.enabledPlugins, env);
		checkClaudeInstall(preflight, config, cwd, claudePlugins);
	}
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".installer-lock");
	try {
		mkdirSync(lock);
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		throw new Error(`Another installer holds ${lock}; if it stopped unexpectedly, remove the empty lock directory before retrying`);
	}
	try {
		const timestamp = `${new Date().toISOString().replaceAll(":", "-")}-${randomUUID().slice(0, 8)}`;
		const backups = path.join(root, "backups", timestamp);
		const shared = new FilePlan(null, null);
		const migration = new FilePlan(null, path.join(backups, "settings"));
		const settings = path.join(root, "data", "settings.json");
		const hasSharedSettings = !removing && existsSync(settings);
		const sources = new Set();
		const guidance = removing ? null : readFileSync(path.join(source, "rules", "AGENTS.md"), "utf8").replaceAll("\r\n", "\n");
		const context = { root, source, version, guidance, cwd, claudePlugins, node: process.execPath, launcher: path.join(root, "launch.mjs") };
		if (!removing) preparePackages(context);
		const plans = selected.map(host => {
			const config = configs[host];
			const scope = scopeFor(host, config);
			// Hermes loads YAML with PyYAML, including YAML 1.1 boolean values.
			const plan = new FilePlan(scope, path.join(backups, host), host === "hermes" ? "1.1" : undefined);
			const hostContext = !removing && (!hasSharedSettings || !plan.history.size) ? {
				...context,
				collectSettings: (overrides, file) => collectSettings(sources, env, home, overrides, file),
			} : context;
			const exclusiveNotes = removing ? [] : hostWriters[host](plan, config, hostContext, exclusive);
			const entries = removing && host === "claude" ? finishClaudeUninstall(plan, config) : plan.finish(removing);
			if (host === "omp") entries.push(...planOmpStore(shared, config, path.basename(scope), context, backups, removing));
			return { host, exclusiveNotes, entries };
		});
		migrateSettings(migration, settings, sources);
		if (!removing) {
			const leaf = `@oh-my-pi/pi-natives-win32-${process.arch}`;
			const addon = stageAddon(root, source, leaf, NATIVE_VERSION);
			const release = stageRelease(root, source, pkg);
			sharedPackages(shared, context);
			shared.text(context.launcher, launcherScript(addon, release));
		}
		const saved = applyFiles([...migration.finish(), ...shared.finish(), ...plans.flatMap(plan => plan.entries)]);
		for (const { host, exclusiveNotes, entries } of plans) {
			log(`${host}: ${removing ? entries.length ? "uninstalled; restored managed edits" : "no managed installation found" : entries.length ? "installed" : "already configured"}`);
			for (const note of exclusiveNotes) log(`  ${note}`);
		}
		for (const dir of saved) log(`Backup: ${dir}`);
		if (!removing) log(`Shared paotui ${version}: ${root}`);
	} finally {
		rmSync(lock, { recursive: true });
	}
}
