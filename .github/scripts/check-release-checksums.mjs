import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { NATIVE_TARBALL } from "../../server/platform.mjs";

const version = process.argv[2];
const nativeAssets = readdirSync(".").filter(file => /^pi-natives-.*\.tgz$/.test(file));
if (nativeAssets.length !== 1 || nativeAssets[0] !== NATIVE_TARBALL) {
	console.error(`The release must contain only ${NATIVE_TARBALL} as its native tarball.`);
	process.exit(1);
}
let expected = "";
for (const file of [`paotui-${version}.tar.gz`, `paotui-${version}.zip`, NATIVE_TARBALL]) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	expected += `${hash.digest("hex")}  ${file}\n`;
}
if (readFileSync("SHA256SUMS", "utf8") !== expected) {
	console.error("SHA256SUMS must contain the exact checksums of both archives and the Windows x64 native tarball, in that order.");
	process.exitCode = 1;
}
