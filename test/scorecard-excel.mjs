import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { requireSameWindowBounds, withOwnedJobWindow } from "./owned-window-foreground.mjs";
import { probeOwnedCoverCentre } from "./owned-window-occlusion.mjs";

const script = fileURLToPath(new URL("./scorecard-excel.ps1", import.meta.url));
const run = promisify(execFile);
export const EXCEL_OPEN_DIALOG_TIMEOUT_MS = 30_000;
const DIALOG_OBSERVATION_MS = 5000;

export async function excelCommand(mode, args) {
	const { stdout } = await run("powershell.exe", ["-NoProfile", "-STA", "-File", script, "-Mode", mode, ...args],
		{ windowsHide: true, timeout: mode === "OpenDialog" ? EXCEL_OPEN_DIALOG_TIMEOUT_MS : 10_000, encoding: "utf8" });
	return JSON.parse(stdout);
}

export function scorecardWorkbook(withWindow, inspect, observer, parse, sleep) {
	const ready = async use => {
		if (!await inspect()) throw new Error("Owned Excel workbook changed");
		return withWindow(use);
	};
	const cell = async (name, frame) => {
		const reply = await withWindow(window => {
			if (frame) requireSameWindowBounds(frame, window);
			return observer("ax_find", { target: window.id, title: name, exact: true, limit: 1 });
		});
		return parse(reply)?.[0];
	};
	const select = async name => {
		const ref = (await cell(name))?.ref;
		if (!ref) return false;
		const clicked = await ready(() => observer("element_click", { ref }));
		if (clicked.isError || clicked.timedOut) return false;
		await sleep(150);
		if (!await inspect()) return false;
		const current = await cell(name);
		return current?.selected === true || current?.focused === true;
	};
	return { ready, cell, select };
}

export async function scorecardExcelDrag(name, col, takeover, { closeExtras, workbook, call, sleep, record }) {
	const source = col + "1", destination = col + "4";
	const skip = note => record(name, 2000, { setup: false, note });
	if (!await closeExtras()) return skip("owned Excel workbook was unavailable");
	if (!await workbook.select(source)) return skip(`Excel did not confirm selection of ${source}`);

	// Selection can scroll the sheet without changing the window rectangle.
	const win = await workbook.ready();
	const from = await workbook.cell(source, win);
	const to = from && await workbook.cell(destination, win);
	if (!to) return skip("the selected Excel range was unavailable");
	const shot = await workbook.ready(current => {
		requireSameWindowBounds(win, current);
		return call("screenshot", { target: current.id });
	});
	const frame = /input coordinate frame (\d+)x(\d+)/.exec(shot.text);
	if (shot.isError || shot.timedOut || !frame)
		return record(name, 2000, { call: shot, effect: false, note: "server screenshot did not establish input coordinates" });
	const reply = await workbook.ready(current => {
		requireSameWindowBounds(win, current);
		const sx = Number(frame[1]) / win.width, sy = Number(frame[2]) / win.height;
		const point = (gx, gy) => ({ x: (gx - win.x) * sx, y: (gy - win.y) * sy });
		const path = [point(from.x + from.width - 2, from.y + from.height - 2), point(to.x + to.width / 2, to.y + to.height - 3)];
		return call("drag", { target: current.id, path, takeover });
	});

	await sleep(400);
	await workbook.ready();
	const filled = (await workbook.cell(destination))?.value;
	const effect = filled === "Apr";
	// A background drag Excel ignores is still honest when the reply says to rerun it in takeover.
	const honestMiss = !takeover && !effect && !reply.isError && /takeover: true/.test(reply.text);
	record(name, 2000, { call: reply, effect, expectedRefusal: honestMiss, note: destination + " reads " + JSON.stringify(filled) + "; " + reply.text });
}

export async function scorecardExcelCoveredClick(windows, frame, cover, point, ref, { deadline, call, sleep, now = Date.now, probeCentre = probeOwnedCoverCentre }) {
	const timeout = () => ({ note: "owned scratch cover placement timed out; no input sent" });
	while (now() < deadline) {
		const result = await withOwnedJobWindow(windows, frame, undefined, current => {
			if (now() >= deadline) return timeout();
			requireSameWindowBounds(frame, current);
			const placement = probeCentre(frame, cover, point);
			if (now() >= deadline) return timeout();
			if (!placement.overlapsCentre)
				return { note: "owned scratch cover did not overlap the measured cell centre; no input sent" };
			if (!placement.coverTopmost) return;
			if (!placement.hitsCover)
				return { note: "the cell centre did not hit the owned scratch cover; no input sent" };
			return call("element_click", { ref }).then(reply => ({ call: reply }));
		}, cover);
		if (result) return result;
		const remaining = deadline - now();
		if (remaining > 0) await sleep(Math.min(100, remaining));
	}
	return timeout();
}

export function excelOwnership({ id, title, inspect, closeDialog, closeWorkbook, wait, sleep }) {
	const tracked = new Map();
	let stopped, unavailable, pending;
	const dispatches = [];
	const stop = error => {
		stopped ??= error?.message ?? String(error);
		return false;
	};
	const matches = (a, b) => a && ["id", "owner", "kind", "thread", "title"].every(key => a[key] === b[key]) &&
		a.owners.join(",") === b.owners.join(",");
	const verify = ({ windows, proxy }, expected) => {
		if (!windows.some(w => w.id === id && w.title === title && w.kind === "XLMAIN" && w.owner === "0"))
			throw new Error("Scratch workbook HWND is missing or changed");
		for (const key of tracked.keys()) {
			if (!windows.some(w => w.id === key)) tracked.delete(key);
		}
		let found;
		for (const w of windows) {
			if (w.id === id || matches(tracked.get(w.id), w)) continue;
			const sameProxy = proxy && proxy === expected?.proxy && w.owners.includes(proxy);
			if (found || !expected || w.kind === "XLMAIN" || !expected.title.test(w.title) ||
				expected.before.has(w.id) || (!sameProxy && !w.owners.includes(expected.owner)))
				throw new Error(`Unknown Excel window in scratch process (HWND ${w.id}, class ${w.kind}, owner ${w.owner})`);
			found = { ...w, ...(sameProxy ? { proxy } : {}) };
		}
		if (found) tracked.set(found.id, found);
		return { windows, proxy };
	};
	const snapshot = async (expected, checkBook = false, recovering = false) => {
		if (stopped && !recovering) return false;
		try {
			const inspected = verify(await inspect(checkBook), expected);
			unavailable = undefined;
			return inspected;
		} catch (error) {
			if (checkBook && error.message === "Excel COM could not verify the active workbook window") {
				unavailable = error.message;
				return false;
			}
			return stop(error);
		}
	};
	const observeDialog = (expected, ms, recovering = false) => wait(async () => {
		const state = await snapshot(expected, false, recovering);
		return state?.windows.find(w => tracked.has(w.id) && !expected.before.has(w.id)) ??
			(!state ? { stopped: true } : undefined);
	}, ms).then(w => w?.stopped ? undefined : w);
	const closeTracked = async (recovering = false) => {
		try {
			for (let i = 0; i < 4; i++) {
				if (!await snapshot(undefined, false, recovering)) return false;
				if (!tracked.size) return true;
				const allowed = [...tracked.values()];
				await closeDialog(allowed.at(-1).id, allowed);
				await sleep(300);
			}
			return !!await snapshot(undefined, false, recovering) && (tracked.size === 0 || stop("Tracked Excel dialog stayed open"));
		} catch (error) {
			return stop(error);
		}
	};
	const closeDirectDialogs = async () => {
		for (const dialog of [...tracked.values()].reverse()) {
			if (!dialog.owners.includes(id)) continue;
			try { await closeDialog(dialog.id, [dialog], true); } catch { /* Keep the original safety failure. */ }
		}
	};
	const reconcilePending = async () => {
		const { expected, event, started } = pending;
		const budget = Math.max(0, started + EXCEL_OPEN_DIALOG_TIMEOUT_MS + 10_000 - Date.now());
		const dialog = budget > 0 ? await observeDialog(expected, budget, true) : undefined;
		event.reconciledAt = new Date().toISOString();
		event.reconciledDialog = dialog?.id ?? null;
		if (!dialog && !event.completedAt) return;
		pending = undefined;
	};
	return {
		ensure: () => snapshot(),
		reason: () => stopped ?? unavailable,
		async expectDialog(title, owner = id) {
			const before = await snapshot(undefined, owner === id);
			return before && { title, owner, proxy: before.proxy, before: new Set(before.windows.map(w => w.id)) };
		},
		waitDialog: (expected, ms) => expected && observeDialog(expected, ms),
		async dispatchDialog(expected, dispatch) {
			if (!expected || stopped) return;
			const event = { title: expected.title.source, owner: expected.owner, proxy: expected.proxy, dispatchedAt: new Date().toISOString() };
			dispatches.push(event);
			pending = { expected, event, started: Date.now() };
			void dispatch().then(() => {
				event.completedAt = new Date().toISOString();
			}, error => {
				event.rejectedAt = new Date().toISOString();
				event.dispatchError = error.killed ? "COM helper timed out" : String(error.message).split("\n")[0].slice(0, 240);
			});
			const dialog = await observeDialog(expected, DIALOG_OBSERVATION_MS);
			if (dialog) {
				event.observedAt = new Date().toISOString();
				pending = undefined;
				return dialog;
			}
			stop(`Excel dialog dispatch uncertain for ${event.title}; stopped further Excel actions`);
			event.stoppedAt = new Date().toISOString();
			await reconcilePending();
		},
		closeExtras: closeTracked,
		async cleanup() {
			if (stopped && dispatches.at(-1)?.reconciledAt === undefined) {
				await closeDirectDialogs();
				return { status: "left-open", reason: stopped };
			}
			if (!await closeTracked(true) || pending) {
				await closeDirectDialogs();
				return { status: "left-open", reason: stopped, dispatches };
			}
			try {
				return { ...await closeWorkbook(), ...(dispatches.length ? { dispatches } : {}) };
			} catch (error) {
				return { status: "left-open", reason: error.message, dispatches };
			}
		},
	};
}
