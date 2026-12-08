import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { jobWindowList, waitForOwnedForeground, withOwnedJobWindow } from "./owned-window-foreground.mjs";
import { chromiumPressOutcome, classifyAxLookup, earlyKeyRelease, failureAfterObservation, matchesObservedCell, pressKeysDelivery, refusalNote, sameAxRows, scorecardAxFindWithin, scorecardNotes, seededAxRows, seededTitle, webview2ClickOutcome, windowListing } from "./scorecard-checks.mjs";
import { recordActivity, scoreMetrics, startActivity, successfulForegroundRetries, summarizeActivity } from "./scorecard-metrics.mjs";
import { scorecardV2 } from "./scorecard-v2.mjs";
import { excelOwnership, scorecardExcelCoveredClick, scorecardExcelDrag, scorecardWorkbook } from "./scorecard-excel.mjs";

const win = (id, title = "Calculator") => ({ id, pid: 123, title, app: "Calculator" });
const reply = windows => ({ text: JSON.stringify(windows) });

function dragFixture(takeover, { selection = "confirmed", moved = false, hint = false, lostAt, replacement } = {}) {
	const name = takeover ? "drag_takeover" : "drag_background";
	const col = takeover ? "O" : "J", source = col + "1", destination = col + "4";
	const win = { id: "11", pid: 111, started: "111001", title: "Scratch - Excel", x: 100, y: 200, width: 400, height: 200 };
	const cells = [], calls = [], records = [];
	let live = lostAt === "initial" ? [] : [replacement ?? win];
	let shift = 0, selected = false, captured = false, filled;
	const windows = jobWindowList({ snapshot: async () => ({ live }) }, async () => [moved && captured ? { ...win, x: 140 } : win]);
	const sleep = async () => {};
	const workbook = scorecardWorkbook(use => withOwnedJobWindow(windows, win, undefined, use), async () => true,
		async (tool, args) => {
			await Promise.resolve();
			if (tool === "element_click") {
				if (selection === "error") return { isError: true };
				if (selection === "confirmed") {
					shift = 40;
					selected = true;
				}
				return { isError: false };
			}
			assert.equal(tool, "ax_find");
			assert.equal(args.target, win.id);
			const title = args.title;
			cells.push([title, shift]);
			if ((lostAt === "source" && cells.length === 3) || (lostAt === "destination" && title === destination))
				live = [];
			return reply([{ ref: "e1", x: 200 + shift, y: title === source ? 230 : 290, width: 20, height: 20,
				selected: !takeover && selected && title === source, focused: takeover && selected && title === source, value: filled }]);
		}, result => JSON.parse(result.text), sleep);
	return { name, source, destination, cells, calls, records, run: () => scorecardExcelDrag(name, col, takeover, {
		closeExtras: async () => true, workbook, sleep,
		call: async (tool, args) => {
			calls.push({ tool, ...args });
			if (tool === "screenshot") {
				captured = true;
				if (lostAt === "screenshot") live = [];
				return { text: "input coordinate frame 400x100" };
			}
			if (!hint) filled = "Apr";
			return { text: hint ? "rerun it once with takeover: true" : "drag: sent" };
		},
		record: (caseName, budget, result) => records.push({ caseName, ...result }),
	}) };
}

for (const takeover of [false, true]) {
	const mode = takeover ? "takeover" : "background";
	test(`${mode} drag uses both post-selection endpoints after the sheet scrolls`, async () => {
		const { name, calls, records, run } = dragFixture(takeover);
		await run();
		assert.deepEqual(calls, [
			{ tool: "screenshot", target: "11" },
			{ tool: "drag", target: "11", path: [{ x: 158, y: 24 }, { x: 150, y: 53.5 }], takeover },
		]);
		assert.equal(records[0].caseName, name);
		assert.equal(records[0].effect, true);
	});

	for (const selection of ["error", "unconfirmed"]) {
		test(`${mode} drag never measures endpoints or dispatches after ${selection} selection`, async () => {
			const { source, cells, calls, records, run } = dragFixture(takeover, { selection });
			await run();
			assert.deepEqual(cells, selection === "error" ? [[source, 0]] : [[source, 0], [source, 0]]);
			assert.deepEqual(calls, []);
			assert.equal(records[0].setup, false);
			assert.match(records[0].note, /did not confirm selection/);
		});
	}

	test(`${mode} drag refuses a window that moves after capturing its frame`, async () => {
		const { calls, run } = dragFixture(takeover, { moved: true });
		await assert.rejects(run(), /Window geometry changed before coordinate input/);
		assert.deepEqual(calls, [{ tool: "screenshot", target: "11" }]);
	});

	for (const lostAt of ["initial", "source", "destination", "screenshot"]) {
		test(`${mode} drag stops scoped requests after job loss at ${lostAt}`, async () => {
			const { source, destination, cells, calls, run } = dragFixture(takeover, { lostAt });
			await assert.rejects(run(), /Owned process changed/);
			assert.deepEqual(cells.map(([title]) => title), lostAt === "initial" ? [] :
				lostAt === "source" ? [source, source, source] : [source, source, source, destination]);
			assert.deepEqual(calls, lostAt === "screenshot" ? [{ tool: "screenshot", target: "11" }] : []);
		});
	}
}

test("only background drag accepts the takeover hint as an honest miss", async () => {
	for (const takeover of [false, true]) {
		const { records, run } = dragFixture(takeover, { hint: true });
		await run();
		assert.equal(records[0].effect, false);
		assert.equal(records[0].expectedRefusal, !takeover);
	}
});

test("a reused Excel PID with a different start cannot authorise the initial AX lookup", async () => {
	const { cells, calls, run } = dragFixture(false, { replacement: { pid: 111, started: "111002" } });
	await assert.rejects(run(), /Owned process changed/);
	assert.deepEqual(cells, []);
	assert.deepEqual(calls, []);
});

for (const placement of ["topmost timeout", "wrong physical root", "no centre overlap", "late window listing", "late physical probe", "unowned cover", "replacement cover window", "valid placement"]) {
	test(`classic covered click handles ${placement} without sending unverified input`, async () => {
		const frame = { id: "11", pid: 111, started: "111001", title: "Scratch - Excel", x: 100, y: 200, width: 400, height: 200 };
		const cover = { id: "12", pid: 120, started: "120001", title: "Scratch cover", x: 180, y: 210, width: 120, height: 60 };
		const point = { x: 210, y: 240 };
		const sent = [], sampled = [];
		let time = 0, physicalRoot = cover.id;
		const windows = jobWindowList({ snapshot: async () => ({ live: placement === "unowned cover" ? [frame] : [frame, cover] }) }, async () => {
			await Promise.resolve();
			if (placement === "wrong physical root") physicalRoot = frame.id;
			if (placement === "late window listing") time = 200;
			if (placement === "replacement cover window") return [frame, { ...cover, id: "30" }];
			return [frame, cover];
		});
		const clicked = { text: "element_click: sent\nPointer verification failed", ms: 9 };
		const result = scorecardExcelCoveredClick(windows, frame, cover, point, "e7", {
			deadline: 200, now: () => time, sleep: async ms => { time += ms; },
			probeCentre: (_host, expectedCover, at) => {
				const overlapsCentre = placement !== "no centre overlap";
				const coverTopmost = placement !== "topmost timeout" && (placement !== "valid placement" || time > 0);
				if (coverTopmost && overlapsCentre) sampled.push(at);
				if (placement === "late physical probe") time = 200;
				return { overlapsCentre, coverTopmost, hitsCover: coverTopmost && overlapsCentre && physicalRoot === expectedCover.id };
			},
			call: async (name, args) => {
				sent.push({ name, ...args, physicalRoot });
				return clicked;
			},
		});
		if (placement === "unowned cover") await assert.rejects(result, /Owned process changed: Scratch cover/);
		else if (placement === "replacement cover window") await assert.rejects(result, /Owned window changed: Scratch cover/);
		else if (placement === "valid placement") assert.deepEqual(await result, { call: clicked });
		else assert.match((await result).note, placement === "wrong physical root" ? /did not hit.*no input sent/
			: placement === "no centre overlap" ? /did not overlap.*no input sent/ : /timed out.*no input sent/);
		assert.deepEqual(sampled, ["valid placement", "wrong physical root", "late physical probe"].includes(placement) ? [point] : []);
		assert.deepEqual(sent, placement === "valid placement" ? [{ name: "element_click", ref: "e7", physicalRoot: cover.id }] : []);
	});
}

for (const reportedX of [42, 85]) {
	test(`scoped lookup scores ${reportedX === 42 ? "matching" : "wrong"} coordinates using the independent observer's session`, async () => {
		const title = "Pick 3", panel = "cc-score-panel";
		const truth = { title, ref: "e55", x: 42, y: 90 };
		const observedGroup = { title: panel, ref: "e51" };
		const candidateGroup = { title: panel, ref: "e2" };
		const candidate = reply([{ ...truth, ref: "e3", x: reportedX }]);
		const observe = async query => {
			assert.equal(query.within, undefined, "The observer cannot resolve the candidate's ref");
			return reply(query.title === panel ? [observedGroup] : query.title === title && query.exact ? [truth] : []);
		};
		const search = async query => {
			if (query.title === panel) return reply([candidateGroup]);
			return query.title === title && query.exact && query.within === candidateGroup.ref ? candidate : reply([]);
		};
		const result = await scorecardAxFindWithin(title, observe, search, payload => JSON.parse(payload.text));
		assert.equal(result.call, candidate);
		assert.equal(result.effect, reportedX === truth.x);
		assert.match(result.note, /observer \[42,90\]/);
	});
}

test("Chromium scorecard requires a settled AX count and one refusal naming the full holder", () => {
	const text = 'BackgroundUnavailable: Window 1 (Chrome_WidgetWin_1) must be in the foreground for this UI Automation action. No action was sent. ' +
		'Foreground is currently held by id 2 "Scratch" (Notepad, pid 42). Ask the user to bring the target window to the foreground.';
	const check = (counts, reply = text, isError = true) => chromiumPressOutcome({
		counts, pressed: { isError, text: reply }, win: { id: "1" }, holder: { id: "2", title: "Scratch", app: "Notepad", pid: 42 }, holderStayed: true,
	});
	const zero = ["Press count 0"], one = ["Press count 1"];
	assert.equal(check([zero, zero]).expectedRefusal, true);
	assert.equal(check([zero, one]).count, null);
	assert.equal(check([[...zero, ...one], zero]).expectedRefusal, false);
	assert.equal(check([undefined, zero]).expectedRefusal, false);
	assert.deepEqual(check([one, one]), { count: 1, effect: true, expectedRefusal: false });
	assert.equal(check([zero, zero], text.replace("Notepad, ", "")).expectedRefusal, false);
	assert.equal(check([zero, zero], text.replace(" Ask the user", " Close the covering app. Ask the user")).expectedRefusal, false);
	assert.equal(check([one, one], "press sent", false).effect, true);
});

test("WebView2 scorecard rejects a sent click with zero presses and checks the foreground-lock refusal", () => {
	const text = "InputFailed: Windows refused to activate the exact target window 1; no input was sent (Windows' foreground lock refused it 3 times in a row). " +
		'Foreground is currently held by id 2 "Cover" (WinForms, pid 42). Ask the user to bring the target window to the foreground.';
	const check = (counts, clicked, holderStayed = true) => webview2ClickOutcome({ counts, clicked, holderStayed,
		win: { id: "1" }, holder: { id: "2", title: "Cover", app: "WinForms", pid: 42 } });
	const zero = ["Press count 0"], one = ["Press count 1"];
	const sent = { isError: false, text: "element_click: sent" };
	const refused = { isError: true, text };
	assert.deepEqual(check([zero, zero], sent), { count: 0, effect: false, expectedRefusal: false });
	assert.equal(check([one, one], sent).effect, true);
	assert.equal(check([zero, zero], refused).expectedRefusal, true);
	assert.equal(check([zero, one], refused).expectedRefusal, false);
	assert.equal(check([zero, zero], { ...refused, text: text + " Retry the click." }).expectedRefusal, false);
	assert.equal(check([zero, zero], refused, false).expectedRefusal, false);
});

test("scorecard distinguishes a failed or truncated listing from an empty listing", () => {
	assert.throws(() => windowListing({ isError: true, text: "[]" }, 500), /listing failed/);
	assert.throws(() => windowListing({ text: "not JSON" }, 500), /listing failed/);
	assert.throws(() => windowListing(reply([win("1")]), 1), /incomplete/);
	assert.throws(() => windowListing(reply([win("1"), win("1")]), 500), /incomplete/);
	assert.deepEqual(windowListing(reply([]), 500), []);
});

test("foreground handoff waits for the inspected fixture, not a different foreground window", async () => {
	const target = win("2", "Owned WebView");
	const child = { pid: target.pid, exitCode: null, signalCode: null };
	const other = { id: "3", pid: 20, title: target.title, focused: true };
	const foreground = { ...target, focused: true };
	const samples = [[target, other], [foreground]];
	assert.equal(await waitForOwnedForeground(child, target, async () => samples.shift()), foreground);
});

test("foreground handoff stops when the fixture disappears, changes or exits", async () => {
	const target = win("2", "Owned WebView");
	const child = { pid: target.pid, exitCode: null, signalCode: null };
	for (const replacement of [{ id: "3" }, { pid: 124 }, { title: "Other window" }]) {
		const foreground = { ...target, ...replacement, focused: true };
		await assert.rejects(waitForOwnedForeground(child, target, async () => [foreground], 0), /identity changed/);
	}
	await assert.rejects(waitForOwnedForeground({ ...child, exitCode: 0 }, target,
		async () => [{ ...target, focused: true }], 0), /identity changed/);
	await assert.rejects(waitForOwnedForeground(child, target, async () => [], 0), /identity changed/);
});

test("foreground handoff stops when it cannot read a window listing", async () => {
	const target = win("2", "Owned WebView");
	const child = { pid: target.pid, exitCode: null, signalCode: null };
	await assert.rejects(waitForOwnedForeground(child, target, async () => {
		throw new Error("listing failed");
	}), /Could not read the foreground for Owned WebView: listing failed/);
});

test("foreground handoff times out without accepting an unfocused fixture", async () => {
	const target = win("2", "Owned WebView");
	const child = { pid: target.pid, exitCode: null, signalCode: null };
	await assert.rejects(waitForOwnedForeground(child, target, async () => [target], 0), /Select the owned fixture/);
});

function fixtureCase(foreign = "") {
	const events = [];
	const records = [];
	let title, opened, switched;
	const calc = { id: "1", pid: 91, title: "Calculator", app: "Application Frame Host" };
	const client = async (name, args) => {
		events.push([name, args]);
		if (name === "element_press" && args.ref === "e1") opened = true;
		let nodes = [];
		if (name === "ax_find" && args.target === "2") nodes = [{ ref: "e1", role: "button" }];
		if (name === "ax_find" && args.target === "3" && args.title === "File name:") nodes = [{ ref: "e2", role: "textfield" }];
		if (name === "ax_find" && args.target === "3" && args.title === "Save") {
			switched = true;
			nodes = [{ ref: "e3", role: "button" }];
		}
		return { text: JSON.stringify(nodes), ms: 1 };
	};
	const { actions } = scorecardV2({ ob: { call: client }, call: client, parse: result => JSON.parse(result.text), dir: "scratch",
		wait: probe => probe(), record: (...row) => records.push(row), detail() {}, rootOwner: () => "2",
		spawnProcess: (exe, args) => {
			title = args[args.indexOf("-Title") + 1];
			events.push(["launch", exe]);
			return { pid: 20, exitCode: null, signalCode: null, on() {} };
		},
		stopProcess: pid => events.push(["stop", pid]),
		windows: async () => {
			events.push(["list"]);
			if (!title) return [calc, { ...calc, id: "8", pid: 92 }]; // concurrent broker activation
			if (foreign === "basename") return [{ id: "2", pid: 91, title, app: "Notepad", path: `C:/user/${title}.txt` }];
			const form = { id: "2", pid: 20, title, app: "PowerShell" };
			const dialog = { id: "3", pid: switched ? 91 : 20, title: `${title} Save As`, app: switched ? "Notepad" : "PowerShell" };
			return opened ? [form, dialog] : [form];
		},
	});
	return { actions, events, records };
}

test("concurrent Calculator activation never launches, presses or closes a user window", async () => {
	const { actions, events, records } = fixtureCase();
	await actions.appcontainer();
	assert.deepEqual(events, []);
	assert.equal(records[0][2].setup, false);
	assert.match(records[0][2].note, /ownership unprovable/);
});

test("matching-basename user tab cannot arm Save As or cleanup", async () => {
	const { actions, events, records } = fixtureCase("basename");
	await actions.save_as();
	assert.equal(records[0][2].setup, false);
	assert.deepEqual(events, [["launch", "powershell.exe"], ["list"], ["stop", 20]]);
});

test("a user tab switch before Save cannot submit or clean up the foreign dialog", async () => {
	const { actions, events } = fixtureCase("switch");
	await assert.rejects(actions.save_as(), /owned Save As dialog changed before Save/);
	assert.deepEqual(events.filter(([name]) => name === "element_press" || name === "stop"), [["element_press", { ref: "e1" }], ["stop", 20]]);
	assert.deepEqual(events.filter(([name]) => name === "element_set_value").map(([, args]) => args.ref), ["e2"]);
});

test("a foreign Excel workbook in the scratch PID stops all dialog and instance cleanup", async () => {
	const operations = [];
	const scratch = { id: "2", owner: "0", kind: "XLMAIN", title: "scratch", thread: 12 };
	const dialog = { id: "3", owner: "5", owners: ["5", "2"], kind: "#32770", title: "Format Cells", thread: 12 };
	const foreign = { ...scratch, id: "4", title: "user workbook" };
	let windows = [scratch];
	const excel = excelOwnership({
		id: scratch.id, title: scratch.title, inspect: async () => ({ windows }), wait: probe => probe(), sleep: async () => {},
		closeDialog: async id => operations.push(["close", id]), closeWorkbook: async () => operations.push(["closeWorkbook"]),
	});
	const expected = await excel.expectDialog(/^Format Cells$/);
	windows = [scratch, dialog];
	assert.deepEqual(await excel.waitDialog(expected, 10), dialog);
	windows = [scratch, dialog, foreign];
	assert.equal(await excel.closeExtras(), false);
	assert.deepEqual(operations, []);
	windows = [scratch, dialog];
	assert.deepEqual(await excel.cleanup(), { status: "left-open", reason: "Unknown Excel window in scratch process (HWND 4, class XLMAIN, owner 0)" });
	assert.deepEqual(operations, [["close", "3"]]);
});

test("Excel closes a tracked modal before its parent on the verified hidden owner", async () => {
	const root = { id: "2", owner: "0", kind: "XLMAIN", title: "scratch", thread: 12 };
	const parent = { id: "3", owner: "5", owners: ["5"], kind: "bosa_sdm_XL9", title: "Find and Replace", thread: 12 };
	const modal = { id: "4", owner: "3", owners: ["3", "5"], kind: "NUIDialog", title: "Microsoft Excel", thread: 12 };
	const operations = [];
	let windows = [root];
	const excel = excelOwnership({
		id: root.id, title: root.title, inspect: async () => ({ windows, proxy: "5" }), wait: probe => probe(), sleep: async () => {},
		closeDialog: async (id, allowed) => {
			assert.deepEqual(allowed.map(w => [w.id, w.proxy]), id === "4" ? [["3", "5"], ["4", "5"]] : [["3", "5"]]);
			operations.push(id);
			windows = windows.filter(w => w.id !== id);
		},
		closeWorkbook: async () => {
			operations.push("closeWorkbook");
			return { status: "scratch-closed" };
		},
	});
	const find = await excel.expectDialog(/^Find and Replace$/);
	windows.push(parent);
	assert.deepEqual(await excel.waitDialog(find, 10), parent);
	const box = await excel.expectDialog(/^Microsoft Excel$/, parent.id);
	windows.push(modal);
	assert.deepEqual(await excel.waitDialog(box, 10), modal);
	assert.deepEqual(await excel.cleanup(), { status: "scratch-closed" });
	assert.deepEqual(operations, ["4", "3", "closeWorkbook"]);
});

test("an uncertain Excel dispatch stops actions and reconciles only its late owned dialog", async () => {
	const root = { id: "2", owner: "0", kind: "XLMAIN", title: "scratch", thread: 12 };
	const dialog = { id: "3", owner: "5", owners: ["5"], kind: "bosa_sdm_XL9", title: "Data Validation", thread: 12 };
	const operations = [];
	let windows = [root];
	let watches = 0;
	const excel = excelOwnership({
		id: root.id, title: root.title, inspect: async () => ({ windows, proxy: "5" }),
		wait: probe => { if (++watches === 2) windows.push(dialog); return probe(); }, sleep: async () => {},
		closeDialog: async id => { operations.push(id); windows = [root]; },
		closeWorkbook: async () => ({ status: "scratch-closed" }),
	});
	const expected = await excel.expectDialog(/^Data Validation$/);
	assert.equal(await excel.dispatchDialog(expected, async () => {}), undefined);
	assert.equal(await excel.ensure(), false);
	assert.match(excel.reason(), /dispatch uncertain/);
	const result = await excel.cleanup();
	assert.equal(result.status, "scratch-closed");
	assert.deepEqual(operations, ["3"]);
	assert.equal(result.dispatches[0].owner, "2");
	assert.equal(result.dispatches[0].reconciledDialog, "3");
	assert.ok(result.dispatches[0].dispatchedAt && result.dispatches[0].reconciledAt);
});

function runExcelHelper(functions, body) {
	const source = fileURLToPath(new URL("./scorecard-excel.ps1", import.meta.url)).replaceAll("'", "''");
	const script = String.raw`
$ErrorActionPreference = 'Stop'
$tokens = $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile('${source}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw ($errors | Out-String) }
$quit = $ast.Find({ param($node)
    $node -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and $node.Member.Value -eq 'Quit'
}, $true)
if ($quit) { throw 'The scorecard must never quit the Excel application' }
foreach ($name in @(${functions.map(name => `'${name}'`).join(",")})) {
    $definition = $ast.Find({ param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
${body}
`;
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
		{ windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return JSON.parse(result);
}

test("every successful Excel opener emits exactly one JSON document", { skip: process.platform !== "win32" }, () => {
	for (const cell of ["", "A1"]) {
		const result = runExcelHelper(["Result", "OpenScratchDialog"], String.raw`
$Cell = '${cell}'
$Control = 'FormatCellsNumberDialog'
$range = [pscustomobject]@{}
$range | Add-Member ScriptMethod Select { $true }
$sheet = [pscustomobject]@{ target = $range }
$sheet | Add-Member ScriptMethod Range { param($cell) $this.target }
$sheets = [pscustomobject]@{ target = $sheet }
$sheets | Add-Member ScriptMethod Item { param($index) $this.target }
$bars = [pscustomobject]@{}
$bars | Add-Member ScriptMethod ExecuteMso { param($control) $true }
OpenScratchDialog @{CommandBars=$bars} @{Worksheets=$sheets}
`);
		assert.deepEqual(result, { status: "opened", reason: "" });
	}
});

test("a workbook arriving before the Excel count stays open", { skip: process.platform !== "win32" }, () => {
	const result = runExcelHelper(["ScratchBook", "CloseScratchWorkbook", "CanTerminateScratchExcel"], String.raw`
$Workbook = 'C:\scratch.xlsx'
$Hwnd = 17
$ExcelPid = 42
$Started = '123456'
$books = [pscustomobject]@{ open = @('scratch') }
$books | Add-Member ScriptProperty Count { $this.open.Count }
$book = [pscustomobject]@{ Windows = @{ Count = 1 }; Books = $books; FullName = $Workbook }
$book | Add-Member ScriptMethod Close {
    param($save)
    if ($save) { throw 'Scratch cleanup must not save' }
    $this.Books.open = @($this.Books.open | Where-Object { $_ -ne 'scratch' })
}
$books | Add-Member NoteProperty scratch $book
$books | Add-Member ScriptMethod Item { param($index) $this.scratch }
$app = [pscustomobject]@{ Hwnd = 17; Workbooks = $books; ProtectedViewWindows = @(); UserControl = $false }
$app | Add-Member ScriptMethod Quit { throw 'Application quit would close the late workbook' }
$retained = ScratchBook $app
$books.open += 'saved-user-workbook'
$result = CloseScratchWorkbook $app $retained
$empty = @{status='scratch-closed'; remainingWorkbooks=0; remainingProtectedViews=0}
$unknown = @{status='scratch-closed'; remainingWorkbooks=$null; remainingProtectedViews=0}
$protected = @{status='scratch-closed'; remainingWorkbooks=0; remainingProtectedViews=1}
@{ cleanup = $result; open = $books.open; userControl = $app.UserControl; decisions=@(
    (CanTerminateScratchExcel $result 42 '123456')
    (CanTerminateScratchExcel $empty 42 '123456')
    (CanTerminateScratchExcel $empty 43 '123456')
    (CanTerminateScratchExcel $empty 42 '123457')
    (CanTerminateScratchExcel $unknown 42 '123456')
    (CanTerminateScratchExcel $protected 42 '123456')
) } | ConvertTo-Json -Compress
`);
	assert.deepEqual(result, {
		cleanup: { status: "scratch-closed", remainingWorkbooks: 1, remainingProtectedViews: 0 },
		open: ["saved-user-workbook"],
		userControl: true,
		decisions: [false, true, false, false, false, false],
	});
});

test("accepted risk: workbook arriving after the zero count is not protected", { skip: process.platform !== "win32" }, () => {
	const result = runExcelHelper(["CloseScratchWorkbook", "CanTerminateScratchExcel"], String.raw`
$ExcelPid = 42
$Started = '123456'
$books = [pscustomobject]@{ open = @('scratch') }
$books | Add-Member ScriptProperty Count {
    $observed = $this.open.Count
    if ($observed -eq 0) { $this.open += 'late-user-workbook' }
    $observed
}
$book = [pscustomobject]@{ Books = $books }
$book | Add-Member ScriptMethod Close { param($save) $this.Books.open = @() }
$app = @{ UserControl=$true; Workbooks=$books; ProtectedViewWindows=@() }
$closed = CloseScratchWorkbook $app $book
@{ observed=$closed.remainingWorkbooks; open=$books.open; wouldTerminate=(CanTerminateScratchExcel $closed 42 '123456') } |
    ConvertTo-Json -Compress
`);
	assert.deepEqual(result, { observed: 0, open: ["late-user-workbook"], wouldTerminate: true });
});

test("scorecard records every foreground holder in full", () => {
	const refusal = id => `${"Win32 details ".repeat(30)} Foreground is currently held by Excel "Scratch workbook ${id}" (window ${id}).`;
	const notes = Array.from({ length: 5 }, (_, i) => refusalNote("dialog not seen", refusal(i)));
	assert.deepEqual(scorecardNotes(notes.map(note => ({ note }))), notes);
	for (let i = 0; i < notes.length; i++) assert.ok(notes[i].endsWith(refusal(i)));
});

test("the browser scorecard distinguishes a background send from takeover and a refusal", () => {
	assert.equal(pressKeysDelivery({ text: "press_keys: sent" }), "background");
	assert.equal(pressKeysDelivery({ text: "press_keys: sent\npress_keys ran in takeover because the window drops background key_combo events" }), "takeover");
	assert.equal(pressKeysDelivery({ isError: true, text: "InputFailed: the takeover failed" }), "error");
	assert.equal(pressKeysDelivery({ text: "unknown reply" }), "unconfirmed");
});

test("scorecard keeps failures after dispatch in the score and overwrites a premature pass", () => {
	const note = "browser observer disconnected";
	assert.deepEqual(failureAfterObservation({ note, calls: 0 }), { invalid: true, note });
	assert.deepEqual(failureAfterObservation({ note, calls: 1 }), { invalid: false, ok: false, postActionFailure: true, note });
	assert.deepEqual(failureAfterObservation({ note, calls: 1, prior: { ok: true, ms: 5 } }),
		{ invalid: false, ok: false, postActionFailure: true, ms: 5, note });
});

test("scorecard validates an AX ref against the full seeded title and reports lookup errors separately", () => {
	const expected = { ref: "e12", role: "checkbox", title: seededTitle(2) };
	assert.equal(classifyAxLookup({}, { ...expected }, expected), "resolved");
	assert.equal(classifyAxLookup({}, { ...expected, title: expected.title.slice(0, 80) + "…" }, expected), "mismatch");
	assert.equal(classifyAxLookup({}, { ...expected, ref: "e13" }, expected), "mismatch");
	assert.equal(classifyAxLookup({}, { ...expected, role: "button" }, expected), "mismatch");
	assert.equal(classifyAxLookup({ isError: true }, null, expected), "lookupError");
});

test("portable scoring ignores latency and fast failed actions earn only legacy speed credit", () => {
	const pass = { correctness: 1, reliability: 1, speed: 1, localSpeed: 1 };
	const slowPass = { ...pass, speed: 0.25, localSpeed: 0.25 };
	const fastFailure = { correctness: 0, reliability: 1, speed: 1, localSpeed: null };
	const scoped = row => scoreMetrics([["action", row]]);
	assert.equal(scoped(pass).portable.raw, scoped(slowPass).portable.raw);
	assert.equal(scoped(fastFailure).legacy.parts.speed, 15);
	assert.equal(scoped(fastFailure).localSpeed.score, null);
	assert.equal(scoped(fastFailure).localSpeed.measuredActions, 0);
	assert.equal(scoreMetrics([["pass", pass], ["fail", fastFailure]]).localSpeed.score, 100);
	assert.equal(scoreMetrics([["stale_refs", slowPass]]).localSpeed.score, null);
});

test("successful internal foreground retries mark verified effects as recovered", () => {
	const reportedForegroundRetries = successfulForegroundRetries("sent\nWindows refused to bring the window forward 2 times; the retry worked\nVerify the effect");
	assert.equal(reportedForegroundRetries, 2);
	assert.equal(recordActivity({ ...startActivity(), reportedForegroundRetries }, { ok: true }).outcome, "recovered");
});

test("recovery and diagnostic gates require observer cell, text rows and early key-up", () => {
	const cell = { role: "cell", title: "H3", value: "Bold" };
	assert.equal(matchesObservedCell([], cell), false);
	assert.equal(matchesObservedCell([{ ...cell, title: "H2" }], cell), false);
	assert.equal(matchesObservedCell([{ ...cell, ref: "e8" }], cell), true);
	const row = '- checkbox "Calibration row 1 with label" [ref=e1]';
	const expected = seededAxRows([row]);
	assert.equal(sameAxRows(expected, seededAxRows([row.replace("e1", "e8")])), true);
	assert.equal(sameAxRows(expected, seededAxRows([row.replace("label", "wrong")])), false);
	assert.equal(earlyKeyRelease("down 700\nup 1200", 5000), true);
	assert.equal(earlyKeyRelease("down 700\nup 5700", 5000), false);
	assert.equal(earlyKeyRelease("down 700", 5000), false);
});

test("completion cost includes failed attempts, keeps safe refusals separate, and is null with zero completions", () => {
	const log = startActivity();
	const failed = recordActivity({ ...log, calls: 1, tokens: 20 }, { ok: false });
	assert.equal(summarizeActivity([failed]).perVerifiedCompletion, null);
	const report = summarizeActivity([
		failed,
		recordActivity({ ...log, calls: 3, scriptedRetries: 1, harnessRestarts: 1, images: 1, pixels: 10, tokens: 40 }, { ok: true }),
		recordActivity({ ...log, calls: 1, tokens: 10 }, { ok: true, expectedRefusal: true }),
		recordActivity(log, { invalid: true }),
	]);
	assert.deepEqual(report.outcomes, { firstPass: 0, recovered: 1, safeRefusal: 1, failure: 1, invalid: 1 });
	assert.equal(report.perVerifiedCompletion.mcpCalls, 2.5);
	assert.equal(report.perVerifiedCompletion.images, 0.5);
	assert.equal(report.perVerifiedCompletion.pixels, 5);
	assert.equal(report.perVerifiedCompletion.estimatedTokens, 35);
	assert.equal(report.perVerifiedCompletion.scriptedRetries, 0.5);
	assert.equal(report.perVerifiedCompletion.harnessRestarts, 0.5);
	assert.equal(report.perVerifiedCompletion.serverInternalRetries, null);
});
