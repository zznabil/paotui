// Build paotui's Windows addon from pinned dependency source plus our local patch.
// Usage: bun scripts/build-native.mjs <disposable-source-checkout> <output-directory>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { NATIVE_BINARY, NATIVE_TAG, NATIVE_VERSION, unsupportedHost } from "../server/platform.mjs";

const revision = "67e3ac158b31c811b126d7e0e201ce62c60001b7";
const unsupported = unsupportedHost();
if (unsupported) throw new Error(unsupported);
const root = realpathSync(path.resolve(import.meta.dir, ".."));
const [sourceArg, outputArg] = process.argv.slice(2);
assert.ok(sourceArg && outputArg, "Usage: bun scripts/build-native.mjs <disposable-source-checkout> <output-directory>");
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
// The pinned build:bindings script uses an x86-64-v2 CPU baseline.
run(process.execPath, ["run", "build:bindings"], path.join(source, "packages", "natives"));
const packageDir = path.join(source, "packages", "natives");
const binary = path.join(packageDir, "native", NATIVE_BINARY);
// These helper modules come from the runtime-selected disposable source checkout.
const { stampNativeVersion } = await import(pathToFileURL(path.join(source, "scripts", "stamp-native-version.ts")).href);
await stampNativeVersion(binary, NATIVE_VERSION);
const { generateNpmPackages } = await import(pathToFileURL(path.join(packageDir, "scripts", "gen-npm-packages.ts")).href);
await generateNpmPackages({ packageDir, version: NATIVE_VERSION, tags: [NATIVE_TAG] });
const native = createRequire(import.meta.url)(binary);
assert.equal(native.__piNativesBuildVersion(), NATIVE_VERSION);
assert.ok(Object.getOwnPropertyDescriptor(native.DesktopSession.prototype, "verificationWarnings")?.get,
	"built addon must support non-blocking verification");
for (const method of ["takeoverBatch", "beginTakeoverLease", "beginCurrentForegroundLease", "endTakeoverLease", "wgcStart", "wgcWaitFrame", "wgcStop"])
	assert.equal(typeof native.DesktopSession.prototype[method], "function", `built addon lacks ${method}`);
mkdirSync(output, { recursive: true });
cpSync(path.join(packageDir, "npm", NATIVE_TAG), path.join(output, "package"), { recursive: true });
console.log(`Built paotui native ${NATIVE_VERSION} for ${NATIVE_TAG} from ${revision}`);
