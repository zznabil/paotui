import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { unsupportedHost } from "../server/platform.mjs";

const unsupported = unsupportedHost();
if (unsupported) {
	console.error(`paotui: ${unsupported}`);
	process.exitCode = 1;
} else {
	// npm.cmd needs cmd.exe on Windows. Do not forward arguments to the shell.
	const result = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "npm install"], {
		cwd: fileURLToPath(new URL("../", import.meta.url)), stdio: "inherit", windowsHide: true,
	});
	if (result.error) console.error(`paotui: could not start npm: ${result.error.message}`);
	process.exitCode = result.status ?? 1;
}
