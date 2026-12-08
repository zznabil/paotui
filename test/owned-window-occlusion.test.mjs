import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { jobWindowList } from "./owned-window-foreground.mjs";
import { probeOwnedCoverCentre, requireOwnedOcclusion, runOcclusionProbe } from "./owned-window-occlusion.mjs";
import { scorecardExcelCoveredClick } from "./scorecard-excel.mjs";

const target = { x: 30, y: 30, width: 40, height: 25 };

test("an occluder cannot be the composition window or share the composition process", () => {
	const host = { id: "246", pid: 123 };
	assert.throws(() => requireOwnedOcclusion(host, { ...host, id: "247" }, target), /Cover must be independent/);
	assert.throws(() => requireOwnedOcclusion(host, { ...host, pid: 124 }, target), /Cover must be independent/);
});

async function withProcessPair(use) {
	const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
	const exited = once(child, "exit");
	try {
		const [hostStarted, coverStarted] = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
			`[Diagnostics.Process]::GetProcessById(${process.pid}).StartTime.ToUniversalTime().Ticks; ` +
			`[Diagnostics.Process]::GetProcessById(${child.pid}).StartTime.ToUniversalTime().Ticks`],
		{ encoding: "utf8", windowsHide: true, timeout: 8_000 }).trim().split(/\s+/);
		await use({ pid: process.pid, started: hostStarted }, { pid: child.pid, started: coverStarted });
	} finally {
		child.stdin.end();
		await exited;
	}
}

test("occlusion refuses a stale process start or an absent window on a live process", { skip: process.platform !== "win32" }, () =>
	withProcessPair((hostProcess, coverProcess) => {
		const host = { ...hostProcess, id: "0", title: "Owned but absent composition" };
		const cover = { ...coverProcess, id: "1", title: "Owned but absent cover" };
		const refusal = cause => error => error.status === 1 && cause.test(error.stderr);
		assert.throws(() => requireOwnedOcclusion(host, { ...cover, started: "1" }, target), refusal(/Owned occlusion process start changed/));
		assert.throws(() => requireOwnedOcclusion(host, cover, target), refusal(/Composition window identity changed/));
	}));

// Replace just the window observations. The same PowerShell and C# check both real process pins.
const windowModel = String.raw`
namespace Scorecard {
    public sealed class CentreModel : Occlusion {
        readonly int hostPid;
        readonly bool replace, topmost;
        int coverPid;

        public CentreModel(int hostPid, int coverPid, bool replace, bool topmost) {
            this.hostPid = hostPid;
            this.coverPid = coverPid;
            this.replace = replace;
            this.topmost = topmost;
        }

        protected override int WindowIdentity(IntPtr window, StringBuilder name) {
            bool host = window.ToInt64() == 11;
            name.Append(host ? "Scratch workbook" : "Scratch cover");
            return host ? hostPid : coverPid;
        }

        protected override long ExtendedStyle(IntPtr window) {
            if (window.ToInt64() != 12) return 0;
            if (replace) coverPid++;
            return topmost ? 8 : 0;
        }

        protected override bool ContainsCentre(IntPtr window, int x, int y) {
            return x == 90 && y == 60;
        }

        protected override IntPtr RootAt(int x, int y) {
            if (replace) Console.Error.WriteLine("Centre hit unchanged HWND 12 on PID " + coverPid);
            return new IntPtr(12);
        }
    }
}
`;

const classicFixtures = (hostProcess, coverProcess) => [
	{ ...hostProcess, id: "11", title: "Scratch workbook", x: 0, y: 0, width: 500, height: 400 },
	{ ...coverProcess, id: "12", title: "Scratch cover", x: 30, y: 30, width: 120, height: 60 },
];
const centre = { x: 90, y: 60 };
const modelRun = (replace, topmost) => (types, request) => runOcclusionProbe(`${types}\n${windowModel}`, request,
	`[Scorecard.CentreModel]::new($r.host.pid, $r.cover.pid, ${replace ? "$true" : "$false"}, ${topmost ? "$true" : "$false"})`);

test("the classic dispatch refuses a different PID taking the same HWND during topmost probing", { skip: process.platform !== "win32" }, () =>
	withProcessPair(async (hostProcess, coverProcess) => {
		const [host, cover] = classicFixtures(hostProcess, coverProcess);
		const windows = jobWindowList({ snapshot: async () => ({ live: [host, cover] }) }, async () => [host, cover]);
		const sent = [];
		const click = replace => scorecardExcelCoveredClick(windows, host, cover, centre, "e7", {
			deadline: 1, now: () => 0, sleep: () => assert.fail("The cover already reports topmost"),
			probeCentre: (host, cover, point) => probeOwnedCoverCentre(host, cover, point, { run: modelRun(replace, true) }),
			call: async (name, args) => {
				sent.push({ name, ...args });
				return { text: "element_click: sent\nPointer verification failed" };
			},
		});
		await assert.rejects(click(true), error => error.status === 1 && /Cover window identity changed/.test(error.stderr)
			&& error.stderr.includes(`Centre hit unchanged HWND 12 on PID ${cover.pid + 1}`));
		assert.deepEqual(sent, []);
		assert.deepEqual(await click(false), { call: { text: "element_click: sent\nPointer verification failed" } });
		assert.deepEqual(sent, [{ name: "element_click", ref: "e7" }]);
	}));

test("classic readback keeps an exact centre hit without imposing topmost after input", { skip: process.platform !== "win32" }, () =>
	withProcessPair((hostProcess, coverProcess) => {
		const [host, cover] = classicFixtures(hostProcess, coverProcess);
		const placement = probeOwnedCoverCentre(host, cover, centre, { requireTopmost: false, run: modelRun(false, false) });
		assert.equal(placement.coverTopmost, false);
		assert.equal(placement.hitsCover, true);
	}));
