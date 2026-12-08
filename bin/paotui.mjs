#!/usr/bin/env node
import { unsupportedHost } from "../server/platform.mjs";

try {
	const args = process.argv.slice(2);
	if (args[0] === "install" || args[0] === "uninstall") {
		const unsupported = unsupportedHost();
		if (unsupported) throw new Error(unsupported);
	}
	const { run } = await import("../installer/install.mjs");
	run(args);
} catch (error) {
	console.error(`paotui: ${error.message}`);
	process.exitCode = 1;
}
