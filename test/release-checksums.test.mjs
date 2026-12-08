import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../.github/scripts/check-release-checksums.mjs", import.meta.url));
const nativeSpec = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
	.optionalDependencies["@oh-my-pi/pi-natives-win32-x64"];
const nativeAsset = new URL(nativeSpec).pathname.split("/").at(-1);

test("release checksum validation requires both archives and only the Windows x64 native tarball", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "paotui-release-checksums-"));
	try {
		const version = "1.2.3";
		const checksums = [`paotui-${version}.tar.gz`, `paotui-${version}.zip`, nativeAsset].map(file => {
			writeFileSync(path.join(dir, file), file);
			return `${createHash("sha256").update(file).digest("hex")}  ${file}\n`;
		});
		const sumsPath = path.join(dir, "SHA256SUMS");
		const run = () => spawnSync(process.execPath, [checker, version], { cwd: dir, encoding: "utf8" });

		writeFileSync(sumsPath, checksums.join(""));
		const complete = run();
		assert.equal(complete.status, 0, complete.stdout + complete.stderr);

		for (const invalid of [checksums[1], checksums.slice(0, 2).join(""), checksums.join("") + checksums[1], [...checksums].reverse().join("")]) {
			writeFileSync(sumsPath, invalid);
			const rejected = run();
			assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
			assert.match(rejected.stderr, /SHA256SUMS must contain the exact checksums of both archives and the Windows x64 native tarball/);
		}
		writeFileSync(sumsPath, checksums.join(""));
		const foreign = nativeAsset.replace("win32-x64", "win32-arm64");
		writeFileSync(path.join(dir, foreign), foreign);
		const extra = run();
		assert.equal(extra.status, 1);
		assert.match(extra.stderr, /The release must contain only .* as its native tarball/);
		unlinkSync(path.join(dir, foreign));
		writeFileSync(path.join(dir, `paotui-${version}.zip`), "changed");
		assert.equal(run().status, 1, "reject an archive that changed after hashing");
		writeFileSync(path.join(dir, `paotui-${version}.zip`), `paotui-${version}.zip`);
		writeFileSync(path.join(dir, nativeAsset), "changed native addon");
		assert.equal(run().status, 1, "reject a native tarball that changed after hashing");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
