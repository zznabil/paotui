// Static checks of the plugin manifests for Claude Code and Antigravity (agy).
// CI runs these checks alongside the hosts' own validators.
// Usage: node scripts/check-manifests.mjs [--tag vX.Y.Z] [--bundled]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];
const fail = msg => problems.push(msg);
const read = rel => JSON.parse(readFileSync(path.join(root, rel), "utf8"));
const exists = rel => existsSync(path.join(root, rel));

const pkg = read("package.json");
const claude = read(".claude-plugin/plugin.json");
const market = read(".claude-plugin/marketplace.json");
const agy = read("plugin.json");
const agyMcp = read("mcp_config.json");
const semver = /^\d+\.\d+\.\d+$/;

// Versions: one version everywhere, and the release tag must match it.
if (!semver.test(pkg.version)) fail(`package.json version ${pkg.version} is not X.Y.Z`);
for (const [file, v] of [[".claude-plugin/plugin.json", claude.version], ["plugin.json", agy.version]])
	if (v !== pkg.version) fail(`${file} version ${v} != package.json ${pkg.version}`);
const tagAt = process.argv.indexOf("--tag");
if (tagAt > 0) {
	const tag = process.argv[tagAt + 1] ?? "";
	if (tag !== `v${pkg.version}`) fail(`tag ${tag} != v${pkg.version} (package.json and plugin manifests)`);
}

// Windows packages: both supported Node architectures use the same archives.
const arches = ["x64", "arm64"];
const addonNames = arches.map(arch => `pi-natives-win32-${arch}`);
const deps = pkg.optionalDependencies ?? {};
const nativeVersion = /export const NATIVE_VERSION = "([^"]+)"/.exec(readFileSync(path.join(root, "server/native.mjs"), "utf8"))?.[1];
const exactEntries = (items, expected) =>
	Array.isArray(items) && items.length === expected.length && expected.every(item => items.includes(item));
if (!exactEntries(pkg.os, ["win32"]) || !exactEntries(pkg.cpu, arches))
	fail("package.json must target Windows x64 and Arm64 only");
if (!/^\d+\.\d+\.\d+-paotui\.\d+$/.test(nativeVersion ?? "") ||
	!exactEntries(Object.keys(deps), addonNames.map(name => `@oh-my-pi/${name}`)) ||
	!addonNames.every(name => deps[`@oh-my-pi/${name}`] ===
		`https://github.com/zznabil/paotui/releases/download/v${pkg.version}/${name}-${nativeVersion}.tgz`))
	fail("package.json must pin both paotui-built Windows addons from this release");

if (process.argv.includes("--bundled")) {
	const scope = "node_modules/@oh-my-pi";
	const entries = dir => readdirSync(path.join(root, dir));
	if (!exists(scope) || !exactEntries(entries(scope), addonNames)) {
		fail("release archive must bundle both Windows addons and no foreign native targets");
	} else {
		for (const [index, name] of addonNames.entries()) {
			const dir = `${scope}/${name}`;
			const manifest = exists(`${dir}/package.json`) && read(`${dir}/package.json`);
			if (!manifest || manifest.name !== `@oh-my-pi/${name}` || manifest.version !== nativeVersion ||
				!exactEntries(manifest.os, ["win32"]) || !exactEntries(manifest.cpu, [arches[index]]) ||
				!entries(dir).some(file => file.endsWith(".node")))
				fail(`release archive is missing the pinned Windows ${arches[index]} addon at ${dir}`);
		}
	}
	const require = createRequire(path.join(root, "package.json"));
	for (const [name, version] of Object.entries(pkg.dependencies)) {
		const manifest = `node_modules/${name}/package.json`;
		if (!exists(manifest) || read(manifest).version !== version) fail(`release archive must bundle ${name}@${version}`);
		else require.resolve(name);
	}
}

// Claude Code plugin + marketplace.
if (claude.name !== "paotui") fail(`.claude-plugin/plugin.json name ${claude.name} != paotui`);
const cServer = claude.mcpServers?.paotui;
if (cServer?.command !== "node" || cServer?.args?.[0] !== "${CLAUDE_PLUGIN_ROOT}/server/index.mjs")
	fail(".claude-plugin/plugin.json mcpServers.paotui must run node ${CLAUDE_PLUGIN_ROOT}/server/index.mjs");
for (const ref of Object.values(cServer?.env ?? {})) {
	const key = /^\$\{user_config\.(\w+)\}$/.exec(ref)?.[1];
	if (key && !claude.userConfig?.[key]) fail(`.claude-plugin/plugin.json env references undeclared user_config.${key}`);
}
if (claude.icon && !exists(claude.icon)) fail(`.claude-plugin/plugin.json icon ${claude.icon} missing`);
const entry = market.plugins?.find(p => p.name === "paotui");
if (!entry || entry.source !== "./") fail(".claude-plugin/marketplace.json must list paotui with source ./");

// Antigravity native plugin (docs: plugins.md, mcp_servers.md, rules.md of the agy-customizations skill).
// Require the root manifest. agy warns when root and nested manifests coexist.
if (exists(".antigravity-plugin/plugin.json")) fail("Remove .antigravity-plugin/plugin.json so agy reads the root plugin.json");
const AGY_KEYS = new Set(["name", "version", "description", "author", "homepage", "repository", "logo", "disabled"]);
for (const k of Object.keys(agy)) if (!AGY_KEYS.has(k)) fail(`plugin.json has unknown key ${k}`);
if (agy.name !== "paotui") fail(`plugin.json name ${agy.name} != paotui`);
for (const k of ["homepage"]) if (agy[k] !== undefined && !/^https:\/\//.test(agy[k])) fail(`plugin.json ${k} must be https://`);
if (agy.logo) {
	if (!exists(agy.logo)) fail(`agy logo ${agy.logo} missing`);
	if (agy.logo.split("/").some(part => part.startsWith("."))) fail(`agy logo ${agy.logo} is under a dot-directory, which the Marketplace bundle drops`);
}
const aServer = agyMcp.mcpServers?.paotui;
if (aServer?.command !== "node" || aServer?.args?.[0] !== "${PLUGIN_ROOT}/server/index.mjs")
	fail("mcp_config.json mcpServers.paotui must run node ${PLUGIN_ROOT}/server/index.mjs");
if (!exists("rules/AGENTS.md")) fail("rules/AGENTS.md missing");
else if (statSync(path.join(root, "rules/AGENTS.md")).size > 24000) fail("rules/AGENTS.md exceeds agy's 24,000-byte rule limit");

// Shared files.
const serverModules = [
	"ax-frames", "ax-glyphs", "blank", "config", "delta", "image-cost",
	"index", "mcp", "native", "platform", "session", "session-worker", "tools", "windows", "win32-value",
];
for (const moduleName of serverModules) {
	const file = `server/${moduleName}.mjs`;
	if (!statSync(path.join(root, file), { throwIfNoEntry: false })?.isFile()) fail(`${file} missing`);
}
if (!exists("server/win32-value-watch.ps1")) fail("server/win32-value-watch.ps1 missing");
const png = readFileSync(path.join(root, "assets/icon.png"));
const [w, h] = [png.readUInt32BE(16), png.readUInt32BE(20)];
if (png.toString("ascii", 1, 4) !== "PNG" || w !== h || w < 512 || w > 2048) fail(`assets/icon.png must be a square PNG of 512-2048 px (got ${w}x${h})`);

if (problems.length) {
	for (const p of problems) console.error(`✘ ${p}`);
	process.exit(1);
}
console.log(`✔ manifests consistent: paotui ${pkg.version} (Claude Code plugin + marketplace, Antigravity plugin + mcp_config + rules)`);
