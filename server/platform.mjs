import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { release } from "node:os";
import path from "node:path";

export const NATIVE_TAG = "win32-x64";
export const NATIVE_LEAF = `@oh-my-pi/pi-natives-${NATIVE_TAG}`;
export const NATIVE_BINARY = `pi_natives.${NATIVE_TAG}.node`;
export const NATIVE_VERSION = "19.4.4-paotui.2";
export const NATIVE_TARBALL = `pi-natives-${NATIVE_TAG}-${NATIVE_VERSION}.tgz`;

const UNSUPPORTED_OS = "Unsupported host: paotui requires Windows 11 or Server 2025 (build 22000 or later). Run paotui on a supported Windows x64 host.";
const AMD64 = 0x8664, ARM64 = 0xaa64;
let kernelMachine;

// Node's process.arch and Windows system-info APIs can describe the emulated CPU.
// The kernel image itself is native; x64 emulation does not redirect this path.
function readKernelMachine() {
	const systemRoot = process.env.SystemRoot || process.env.windir;
	if (!systemRoot) return null;
	try {
		const fd = openSync(path.join(systemRoot, "System32", "ntoskrnl.exe"), "r");
		try {
			const header = Buffer.alloc(64);
			if (readSync(fd, header, 0, 64, 0) !== 64 || header.readUInt16LE(0) !== 0x5a4d) return null;
			const offset = header.readUInt32LE(0x3c);
			if (readSync(fd, header, 0, 6, offset) !== 6 || header.readUInt32LE(0) !== 0x4550) return null;
			return header.readUInt16LE(4);
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

export function unsupportedHost() {
	if (process.platform !== "win32") return UNSUPPORTED_OS;
	if (process.arch !== "x64")
		return `Unsupported Node.js architecture: ${process.arch}. Run paotui with x64 Node.js on a Windows x64 host.`;
	if (!(Number(release().split(".")[2]) >= 22000)) return UNSUPPORTED_OS;
	const machine = kernelMachine ??= readKernelMachine();
	if (machine === null)
		return "Cannot verify Windows architecture: the Windows kernel image is unreadable. Run paotui on a Windows x64 host with readable system files.";
	if (machine !== AMD64)
		return `Unsupported Windows architecture: ${machine === ARM64 ? "Arm64" : `0x${machine.toString(16)}`}. Run paotui on a Windows x64 host.`;
}

export function findBundledAddon(root) {
	const dir = path.join(root, "node_modules", NATIVE_LEAF);
	const manifest = path.join(dir, "package.json");
	if (!existsSync(manifest)) return null;
	const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
	if (name !== NATIVE_LEAF || version !== NATIVE_VERSION) return null;
	// The pinned build emits this x64 baseline binary, including on AVX2 hosts.
	const binary = path.join(dir, NATIVE_BINARY);
	return existsSync(binary) ? binary : null;
}
