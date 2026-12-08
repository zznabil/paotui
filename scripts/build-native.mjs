// Build paotui's Windows addon from pinned dependency source plus our local patch.
// Usage: bun scripts/build-native.mjs <disposable-source-checkout> <output-directory>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_VERSION } from "../server/native.mjs";

const revision = "a9fcb2a51bc7fc9f35796d872ade47c9298e114e";
const root = realpathSync(path.resolve(import.meta.dir, ".."));
const [sourceArg, outputArg] = process.argv.slice(2);
assert.ok(sourceArg && outputArg, "Usage: bun scripts/build-native.mjs <disposable-source-checkout> <output-directory>");
assert.equal(process.platform, "win32");
assert.ok(["x64", "arm64"].includes(process.arch));
const source = realpathSync(sourceArg);
const output = path.resolve(outputArg);
// Never apply our patch to the user's upstream checkout.
assert.ok(source.startsWith(`${root}${path.sep}`), "native source checkout must be inside paotui");
const run = (command, args, cwd = source, capture = false) => {
	const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
	if (result.error) throw result.error;
	assert.equal(result.status, 0, `${command} ${args.join(" ")} failed`);
	return capture ? result.stdout.trim() : undefined;
};
assert.equal(run("git", ["rev-parse", "HEAD"], source, true), revision, "native source revision differs from the reviewed dependency");
const patch = path.join(root, "patches", "native-advisory.patch");
run("git", ["apply", "--check", patch]);
run("git", ["apply", patch]);
run(process.execPath, ["install", "--frozen-lockfile", "--ignore-scripts"]);
run(process.execPath, ["run", "build:bindings"], path.join(source, "packages", "natives"));
const packageDir = path.join(source, "packages", "natives");
const tag = `win32-${process.arch}`;
const binary = path.join(packageDir, "native", `pi_natives.${tag}.node`);
// These helper modules come from the runtime-selected disposable source checkout.
const { stampNativeVersion } = await import(pathToFileURL(path.join(source, "scripts", "stamp-native-version.ts")).href);
await stampNativeVersion(binary, NATIVE_VERSION);
const { generateNpmPackages } = await import(pathToFileURL(path.join(packageDir, "scripts", "gen-npm-packages.ts")).href);
await generateNpmPackages({ packageDir, version: NATIVE_VERSION, tags: [tag] });
const native = createRequire(import.meta.url)(binary);
assert.equal(native.__piNativesBuildVersion(), NATIVE_VERSION);
assert.ok(Object.getOwnPropertyDescriptor(native.DesktopSession.prototype, "verificationWarnings")?.get,
	"built addon must support non-blocking verification");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(path.join(output, ".pack-"));
try {
	cpSync(path.join(packageDir, "npm", tag), path.join(stage, "package"), { recursive: true });
	run("tar", ["-czf", path.join(output, `pi-natives-${tag}-${NATIVE_VERSION}.tgz`), "-C", stage, "package"]);
} finally {
	rmSync(stage, { recursive: true, force: true });
}
console.log(`Built paotui native ${NATIVE_VERSION} for ${tag} from ${revision}`);
