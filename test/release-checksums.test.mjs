import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../.github/scripts/check-release-checksums.mjs", import.meta.url));
const nativeAssets = Object.values(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).optionalDependencies)
	.map(spec => new URL(spec).pathname.split("/").at(-1)).sort();

test("release checksum validation requires the exact manifest for archives and native tarballs", () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "paotui-release-checksums-"));
	try {
		const version = "1.2.3";
		const checksums = [`paotui-${version}.tar.gz`, `paotui-${version}.zip`, ...nativeAssets].map(file => {
			writeFileSync(path.join(dir, file), file);
			return `${createHash("sha256").update(file).digest("hex")}  ${file}\n`;
		});
		const sumsPath = path.join(dir, "SHA256SUMS");
		const run = () => spawnSync(process.execPath, [checker, version], { cwd: dir, encoding: "utf8" });

		writeFileSync(sumsPath, checksums.join(""));
		const complete = run();
		assert.equal(complete.status, 0, complete.stdout + complete.stderr);

		for (const invalid of [checksums[1], checksums.slice(0, 2).join(""), checksums.join("") + checksums[1], checksums[1] + checksums[0]]) {
			writeFileSync(sumsPath, invalid);
			const rejected = run();
			assert.equal(rejected.status, 1, rejected.stdout + rejected.stderr);
			assert.match(rejected.stderr, /SHA256SUMS must contain the exact checksums of both archives and both native tarballs/);
		}
		writeFileSync(sumsPath, checksums.join(""));
		writeFileSync(path.join(dir, `paotui-${version}.zip`), "changed");
		assert.equal(run().status, 1, "reject an archive that changed after hashing");
		writeFileSync(path.join(dir, `paotui-${version}.zip`), `paotui-${version}.zip`);
		writeFileSync(path.join(dir, nativeAssets[0]), "changed native addon");
		assert.equal(run().status, 1, "reject a native tarball that changed after hashing");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
