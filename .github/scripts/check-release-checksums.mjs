import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";

const version = process.argv[2];
const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const nativeAssets = Object.values(pkg.optionalDependencies).map(spec => new URL(spec).pathname.split("/").at(-1)).sort();
let expected = "";
for (const file of [`paotui-${version}.tar.gz`, `paotui-${version}.zip`, ...nativeAssets]) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	expected += `${hash.digest("hex")}  ${file}\n`;
}
if (readFileSync("SHA256SUMS", "utf8") !== expected) {
	console.error("SHA256SUMS must contain the exact checksums of both archives and both native tarballs, in that order.");
	process.exitCode = 1;
}
