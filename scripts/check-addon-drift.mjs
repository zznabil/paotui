// Addon drift check. The plugin pins the oh-my-pi desktop addon exactly. This script reports:
//   1. local mismatch: a pin location disagrees with `server/platform.mjs` NATIVE_VERSION
//   2. upstream drift: npm publishes a different version of the Windows x64 leaf package
// Usage: node scripts/check-addon-drift.mjs [--offline]
// Exit: 0 in sync, 1 mismatch or drift, 2 npm unreachable (online mode only).
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_LEAF } from "../server/platform.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = rel => readFileSync(path.join(root, rel), "utf8");

/** Every place that names the pinned version, as { where, version }. */
export function collectPins(files) {
	const pins = [];
	const nv = /export const NATIVE_VERSION = "([^"]+)"/.exec(files.platform);
	pins.push({ where: "server/platform.mjs NATIVE_VERSION", version: nv?.[1] });
	const deps = JSON.parse(files.pkg).optionalDependencies ?? {};
	const spec = deps[NATIVE_LEAF];
	const packageVersion = typeof spec === "string" ? /\/pi-natives-win32-x64-([^/]+)\.tgz$/.exec(spec)?.[1] : undefined;
	pins.push({ where: `package.json ${NATIVE_LEAF}`, version: packageVersion });
	for (const name of Object.keys(deps)) {
		if (name !== NATIVE_LEAF) pins.push({ where: `package.json unexpected native dependency ${name}` });
	}
	const notice = /version ([0-9][^\s,(]*)/.exec(files.notice);
	pins.push({ where: "NOTICE", version: notice?.[1] });
	const readme = /pi-natives-win32-x64@([0-9][^\s`(,]*)/.exec(files.readme);
	pins.push({ where: "README.md", version: readme?.[1] });
	return pins;
}

/** Locations whose version differs from NATIVE_VERSION (a missing version counts as a mismatch). */
export function localMismatches(pins) {
	const want = pins[0].version;
	return pins.filter(p => !p.version || p.version !== want).map(p => ({ ...p, want }));
}

/** The Windows x64 leaf's npm `latest`, if it differs from the pinned base version. */
export function upstreamDrift(want, latest) {
	return latest === want ? null : { name: NATIVE_LEAF, pinned: want, latest };
}

async function npmLatest(name) {
	const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`, { signal: AbortSignal.timeout(20000) });
	if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
	return (await res.json()).version;
}

async function main() {
	const offline = process.argv.includes("--offline");
	const files = {
		platform: read("server/platform.mjs"),
		pkg: read("package.json"),
		// Native builds belong to paotui; upstream drift compares their unpatched base version.
		notice: read("NOTICE"),
		readme: read("README.md"),
	};
	const pins = collectPins(files);
	const want = pins[0].version;
	const bad = localMismatches(pins);
	console.log(`pinned addon: ${want} (${pins.length} locations)`);
	for (const m of bad) {
		console.log(`MISMATCH ${m.where}: ${m.version ?? "not found"} (expected ${m.want})`);
	}
	if (offline || bad.length) {
		console.log(bad.length ? "local pins disagree" : "offline: local pins agree");
		process.exitCode = bad.length ? 1 : 0;
		return;
	}
	let latest;
	try {
		latest = await npmLatest(NATIVE_LEAF);
	} catch (error) {
		console.log(`npm unreachable: ${error.message}`);
		process.exitCode = 2;
		return;
	}
	const drift = upstreamDrift(want.split("-")[0], latest);
	if (drift) {
		console.log(`DRIFT ${drift.name}: pinned ${drift.pinned}, npm latest ${drift.latest}`);
		process.exitCode = 1;
	} else {
		console.log(`in sync: ${NATIVE_LEAF} at npm latest ${latest}`);
	}
}

// A symlinked install directory must not prevent the CLI from running.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
