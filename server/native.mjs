// Locates (and on first use installs) the prebuilt oh-my-pi desktop addon.
//
// The addon is the published `@oh-my-pi/pi-natives-win32-<arch>` leaf
// package (MIT, https://github.com/can1357/oh-my-pi). Its own JS loader in
// `@oh-my-pi/pi-natives` needs Bun (`import.meta.dir`), so this file loads
// the N-API `.node` file directly, which works in Node.js.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS } from "./config.mjs";
import { dataDir } from "./settings.mjs";
import { findBundledAddon } from "./platform.mjs";

export const NATIVE_VERSION = "19.4.4-paotui.1";
const LEAF = `@oh-my-pi/pi-natives-win32-${process.arch}`;

/** Desktop methods this server calls; an addon without them is the wrong ABI. */
const REQUIRED = [
	"listDisplays", "listWindows", "listApplications", "openApplication", "capture", "captureRegion", "observe",
	"click", "moveMouse", "drag", "scroll", "typeText", "keyChord", "raiseWindow", "menuItems", "menuSelect",
	"axSnapshot", "axQuery", "axNode", "axAttributes", "axChildren", "axParent", "axElementAt", "axFocused",
	"axPerform", "axSetValue", "axFocus", "axClick", "axType", "axKeyChord",
	"setRunDeadline", "cancel", "close",
];
/** Getters read on the session. */
const REQUIRED_GETTERS = ["capabilities", "screenState", "escapeStops", "verificationWarnings"];
/** Top-level clipboard functions. */
const REQUIRED_FUNCTIONS = ["readTextFromClipboard", "readImageFromClipboard", "copyToClipboard"];
const INSTALL_MS = SETTINGS.install_timeout_ms;
const INSTALL_CLEANUP_MS = 5000;
const NPM_ARGS = "install --no-audit --no-fund --ignore-scripts --omit=dev --no-package-lock";

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");


async function stopNpm(child) {
	const exited = once(child, "close");
	const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	const killed = once(killer, "close").then(([code, signal]) => {
		if (code !== 0) throw new Error(`taskkill exited with ${signal ?? `code ${code}`}`);
	});
	let timer;
	try {
		await Promise.race([
			Promise.all([exited, killed]),
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					killer.kill();
					reject(new Error(`npm process tree did not stop within ${INSTALL_CLEANUP_MS} ms`));
				}, INSTALL_CLEANUP_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function installDirReleased(dir) {
	try {
		const real = realpathSync.native(dir);
		// A same-path rename checks Windows delete sharing without moving install data.
		renameSync(real, real);
		return true;
	} catch (error) {
		return error.code === "ENOENT";
	}
}

function npmInstall(dir, log) {
	mkdirSync(dir, { recursive: true });
	const spec = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8")).optionalDependencies[LEAF];
	writeFileSync(
		path.join(dir, "package.json"),
		JSON.stringify({ name: "paotui-deps", private: true, dependencies: { [LEAF]: spec } }, null, 2),
	);
	log(`installing ${LEAF}@${NATIVE_VERSION} into ${dir} (one-time; about 145–170 MB unpacked)`);
	// npm is npm.cmd on Windows, which needs cmd.exe; a fixed command string avoids
	// spawn's args-with-shell path (DEP0190). stdout carries the MCP protocol, so npm
	// output goes to stderr only.
	const child = spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `npm ${NPM_ARGS}`], {
		cwd: dir, stdio: ["ignore", process.stderr, process.stderr], windowsHide: true,
	});
	return new Promise((resolve, reject) => {
		let timedOut = false;
		const timer = setTimeout(async () => {
			timedOut = true;
			const message = `InstallTimeout: npm install of ${LEAF}@${NATIVE_VERSION} took longer than ${INSTALL_MS} ms in ${dir}`;
			log(`npm install exceeded ${INSTALL_MS} ms; killing it`);
			try {
				if (child.pid) await stopNpm(child);
			} catch (cause) {
				const exited = child.exitCode !== null || child.signalCode !== null;
				const next = exited && installDirReleased(dir)
					? "check the network and retry"
					: "check whether the npm install is still running and stop it if needed before retrying";
				reject(new Error(`${message}; ${cause.message}; ${next}`, { cause }));
				return;
			}
			reject(new Error(`${message}; check the network and retry`));
		}, INSTALL_MS);
		child.once("error", error => {
			clearTimeout(timer);
			if (!timedOut) reject(error);
		});
		child.once("close", code => {
			clearTimeout(timer);
			if (timedOut) return;
			code === 0 ? resolve() : reject(new Error(`npm install exited with code ${code} in ${dir}`));
		});
	});
}

let loading;

/** Resolve the native addon module, installing it into the data dir when absent. */
export function loadNative(log = () => {}) {
	loading ??= (async () => {
		let file = process.env.PAOTUI_NATIVE_FILE;
		if (file && !existsSync(file)) throw new Error(`Shared addon missing at ${file}; rerun paotui install`);
		if (!file) {
			const dir = dataDir();
			file = findBundledAddon(pluginRoot, LEAF, NATIVE_VERSION) ?? findBundledAddon(dir, LEAF, NATIVE_VERSION);
			if (!file) {
				await npmInstall(dir, log);
				file = findBundledAddon(dir, LEAF, NATIVE_VERSION);
			}
		}
		if (!file || !existsSync(file)) throw new Error(`Could not find ${LEAF}@${NATIVE_VERSION} after install`);
		const native = createRequire(import.meta.url)(file);
		const proto = native.DesktopSession?.prototype;
		const missing = [
			...REQUIRED.filter(m => typeof proto?.[m] !== "function"),
			...REQUIRED_GETTERS.filter(g => !proto || !(g in proto)),
			...REQUIRED_FUNCTIONS.filter(f => typeof native[f] !== "function"),
		];
		if (missing.length) throw new Error(`Desktop addon at ${file} lacks: ${missing.join(", ")}`);
		log(`loaded ${file}`);
		return { native, file };
	})();
	loading.catch(() => {
		loading = undefined; // allow a retry on the next call
	});
	return loading;
}
