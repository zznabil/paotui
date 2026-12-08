import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NATIVE_TARBALL } from "../../server/platform.mjs";

export function releaseArchiveNames(version) {
	return [`paotui-${version}.tar.gz`, `paotui-${version}.zip`, NATIVE_TARBALL];
}

export async function sha256File(file) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest("hex");
}

export async function checkReleaseChecksums(version, directory = ".") {
	const nativeAssets = readdirSync(directory).filter(file => /^pi-natives-.*\.tgz$/.test(file));
	if (nativeAssets.length !== 1 || nativeAssets[0] !== NATIVE_TARBALL)
		throw new Error(`The release must contain only ${NATIVE_TARBALL} as its native tarball.`);

	let expected = "";
	for (const file of releaseArchiveNames(version))
		expected += `${await sha256File(path.join(directory, file))}  ${file}\n`;
	if (readFileSync(path.join(directory, "SHA256SUMS"), "utf8") !== expected)
		throw new Error("SHA256SUMS must contain the exact checksums of both archives and the Windows x64 native tarball, in that order.");
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		await checkReleaseChecksums(process.argv[2]);
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
