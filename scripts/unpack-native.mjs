// Install this build's local native tarballs without fetching unpublished release URLs.
// Usage: node scripts/unpack-native.mjs <tarball-directory> <package-root>
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { NATIVE_VERSION } from "../server/native.mjs";

const [archives, destination] = process.argv.slice(2).map(value => path.resolve(value));
assert.ok(archives && destination, "Usage: node scripts/unpack-native.mjs <tarball-directory> <package-root>");
assert.equal(process.platform, "win32", "native release validation requires Windows");
const tar = path.join(process.env.SystemRoot, "System32", "tar.exe");
const pkg = JSON.parse(readFileSync(path.join(destination, "package.json"), "utf8"));
for (const arch of ["arm64", "x64"]) {
	const name = `@oh-my-pi/pi-natives-win32-${arch}`;
	const archive = path.basename(new URL(pkg.optionalDependencies[name]).pathname);
	const dir = path.join(destination, "node_modules", name);
	mkdirSync(dir, { recursive: true });
	const result = spawnSync(tar, ["-xzf", path.join(archives, archive), "-C", dir, "--strip-components=1"], { stdio: "inherit" });
	if (result.error) throw result.error;
	assert.equal(result.status, 0, `cannot extract ${archive}`);
	const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
	assert.equal(manifest.name, name);
	assert.equal(manifest.version, NATIVE_VERSION);
	assert.deepEqual(manifest.os, ["win32"]);
	assert.deepEqual(manifest.cpu, [arch]);
	for (const file of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) assert.ok(existsSync(path.join(dir, file)), `${name} lacks ${file}`);
	if (process.platform === "win32" && process.arch === arch) {
		const native = createRequire(import.meta.url)(dir);
		assert.equal(native.__piNativesBuildVersion(), NATIVE_VERSION);
		assert.ok(Object.getOwnPropertyDescriptor(native.DesktopSession.prototype, "verificationWarnings")?.get,
			`${name} lacks non-blocking verification`);
	}
	console.log(`Validated ${name}@${NATIVE_VERSION}`);
}
