// Install this build's local x64 tarball without fetching its unpublished release URL.
// Usage: node scripts/unpack-native.mjs <tarball-directory> <package-root>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NATIVE_BINARY, NATIVE_LEAF, NATIVE_TARBALL, NATIVE_VERSION, unsupportedHost } from "../server/platform.mjs";

const [archives, destination] = process.argv.slice(2).map(value => path.resolve(value));
assert.ok(archives && destination, "Usage: node scripts/unpack-native.mjs <tarball-directory> <package-root>");
const unsupported = unsupportedHost();
if (unsupported) throw new Error(unsupported);
const tar = path.join(process.env.SystemRoot, "System32", "tar.exe");
const dir = path.join(destination, "node_modules", NATIVE_LEAF);
mkdirSync(dir, { recursive: true });
const result = spawnSync(tar, ["-xzf", path.join(archives, NATIVE_TARBALL), "-C", dir, "--strip-components=1"], { stdio: "inherit" });
if (result.error) throw result.error;
assert.equal(result.status, 0, `cannot extract ${NATIVE_TARBALL}`);
const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
assert.equal(manifest.name, NATIVE_LEAF);
assert.equal(manifest.version, NATIVE_VERSION);
assert.deepEqual(manifest.os, ["win32"]);
assert.deepEqual(manifest.cpu, ["x64"]);
assert.equal(manifest.main, `./${NATIVE_BINARY}`);
assert.deepEqual(readdirSync(dir).filter(file => file.endsWith(".node")), [NATIVE_BINARY]);
for (const file of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) assert.ok(existsSync(path.join(dir, file)), `${NATIVE_LEAF} lacks ${file}`);
const native = createRequire(import.meta.url)(dir);
assert.equal(native.__piNativesBuildVersion(), NATIVE_VERSION);
assert.ok(Object.getOwnPropertyDescriptor(native.DesktopSession.prototype, "verificationWarnings")?.get,
	`${NATIVE_LEAF} lacks non-blocking verification`);
console.log(`Validated ${NATIVE_LEAF}@${NATIVE_VERSION}`);
