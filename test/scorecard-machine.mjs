import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NATIVE_LEAF } from "../server/platform.mjs";

export function bravePath() {
	const override = process.env.PAOTUI_SCORECARD_CHROMIUM;
	if (override && path.basename(override).toLowerCase() === "brave.exe" && existsSync(override)) return override;
	for (const root of [process.env.ProgramFiles ?? "C:/Program Files", process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]) {
		if (!root) continue;
		const file = path.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe");
		if (existsSync(file)) return file;
	}
}

export function chromiumPath() {
	return [process.env.PAOTUI_SCORECARD_CHROMIUM,
		"C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
		"C:/Program Files/Microsoft/Edge/Application/msedge.exe",
		"C:/Program Files/Google/Chrome/Application/chrome.exe"].find(file => file && existsSync(file)) ?? bravePath();
}

const quote = file => `'${file.replace(/'/g, "''")}'`;

export function loadedAddonVersion(line) {
	const loaded = /^\[paotui\] loaded (.+\.node)$/.exec(line)?.[1];
	if (!loaded) return null;
	try {
		const manifest = JSON.parse(readFileSync(path.join(path.dirname(loaded), "package.json"), "utf8"));
		return manifest.name === NATIVE_LEAF && typeof manifest.version === "string" ? manifest.version : null;
	} catch { return null; }
}

export function machineMetadata({ excel, displays, serverRoot, harnessSha256 }) {
	const monitors = Array.isArray(displays) ? displays : null;
	const browser = chromiumPath();
	const brave = bravePath();
	const command = [
		"Add-Type -AssemblyName System.Windows.Forms",
		"function Version($p) { if ($p -and (Test-Path -LiteralPath $p)) { (Get-Item -LiteralPath $p).VersionInfo.ProductVersion } }",
		"function PackageVersion($n) { Get-AppxPackage -Name $n -ErrorAction SilentlyContinue | ForEach-Object { $_.Version.ToString() } }",
		"$processors = @(Get-CimInstance Win32_Processor | Select-Object Name,NumberOfCores,NumberOfLogicalProcessors)",
		"$version = Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion' -ErrorAction SilentlyContinue",
		"$scheme = (& powercfg.exe /getactivescheme | Out-String).Trim()",
		"$build = if ($version.CurrentBuild) { $version.CurrentBuild + '.' + $version.UBR }",
		`$apps = @{ excel=(Version ${quote(excel)}); chromium=(Version ${browser ? quote(browser) : "$null"}); brave=(Version ${brave ? quote(brave) : "$null"}); calculator=(PackageVersion Microsoft.WindowsCalculator); winForms=[Environment]::Version.ToString() }`,
		"[pscustomobject]@{cpu=$processors; powerSource=[Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus.ToString(); powerPlan=$scheme; osBuild=$build; apps=$apps} | ConvertTo-Json -Depth 5 -Compress",
	].join("\n");
	let details = {}, queryError;
	try {
		details = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8", windowsHide: true, timeout: 8000 }));
	} catch (error) { queryError = error.message.split("\n").at(-1); }
	let manifest;
	try { manifest = JSON.parse(readFileSync(path.join(serverRoot, "package.json"), "utf8")); } catch {}
	return {
		cpu: details.cpu?.length ? details.cpu.map(cpu => cpu.Name.trim()) : [os.cpus()[0]?.model].filter(Boolean),
		physicalCores: details.cpu?.length ? details.cpu.reduce((n, cpu) => n + cpu.NumberOfCores, 0) : null,
		logicalCores: details.cpu?.length ? details.cpu.reduce((n, cpu) => n + cpu.NumberOfLogicalProcessors, 0) : os.cpus().length,
		powerSource: details.powerSource ?? null,
		powerPlan: details.powerPlan || null,
		osBuild: details.osBuild ?? os.release(),
		displayCount: monitors?.length ?? null,
		displays: monitors?.map(({ id, x, y, width, height, scale, pixelWidth, pixelHeight }) => ({ id, x, y, width, height, scale, pixelWidth, pixelHeight,
			dpi: typeof scale === "number" ? Math.round(scale * 96) : null })) ?? null,
		apps: details.apps ?? null,
		chromium: browser ? path.basename(browser) : null,
		serverVersion: manifest?.version ?? null,
		addonRequestedVersion: manifest?.optionalDependencies?.[NATIVE_LEAF] ?? null,
		harnessSha256,
		...(queryError ? { queryError } : {}),
	};
}
