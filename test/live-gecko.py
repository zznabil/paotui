"""Owned Waterfox live regressions. Run python test/live-gecko.py [waterfox.exe] on an interactive Windows desktop."""
from __future__ import annotations
import sys

if sys.platform != "win32":
    sys.exit("This live fixture requires Windows and Waterfox.")
if not __debug__:
    sys.exit("Run without Python optimization so the fixture checks its owned windows.")

import _winapi
import ctypes as ct
from ctypes import wintypes as wt
import http.server
import json
import os
from pathlib import Path
from queue import Queue, Empty
import subprocess
import threading
import time
import shutil
import tempfile
import tkinter as tk
import uuid

test_dir = Path(__file__).resolve().parent
repo = test_dir.parent
title = f"Paotui Gecko {uuid.uuid4().hex[:12]}"
node = shutil.which("node.exe")
u32 = ct.WinDLL("user32", use_last_error=True)
k32 = ct.WinDLL("kernel32", use_last_error=True)

def api(library, name, result, params):
    function = getattr(library, name)
    function.restype = result
    function.argtypes = params
    return function

h = wt.HANDLE
d = wt.DWORD
b = wt.BOOL
foreground_window = api(u32, "GetForegroundWindow", h, [])
root_window = api(u32, "GetAncestor", h, [h, wt.UINT])
window_at = api(u32, "WindowFromPoint", h, [wt.POINT])
window_rect = api(u32, "GetWindowRect", b, [h, ct.POINTER(wt.RECT)])
window_owner = api(u32, "GetWindowThreadProcessId", d, [h, ct.POINTER(d)])
window_valid = api(u32, "IsWindow", b, [h])
set_window = api(u32, "SetWindowPos", b, [h, h, ct.c_int, ct.c_int, ct.c_int, ct.c_int, wt.UINT])
set_foreground = api(u32, "SetForegroundWindow", b, [h])
api(u32, "SetProcessDpiAwarenessContext", b, [h])(-4)
create_job = api(k32, "CreateJobObjectW", h, [h, wt.LPCWSTR])
set_job = api(k32, "SetInformationJobObject", b, [h, ct.c_int, h, d])
query_job = api(k32, "QueryInformationJobObject", b, [h, ct.c_int, h, d, ct.POINTER(d)])
assign_job = api(k32, "AssignProcessToJobObject", b, [h, h])
kill_job = api(k32, "TerminateJobObject", b, [h, wt.UINT])
resume_thread = api(k32, "ResumeThread", d, [h])

class BasicLimits(ct.Structure):
    _fields_ = [("ProcessTime", ct.c_longlong), ("JobTime", ct.c_longlong),
        ("Flags", d), ("MinWorkingSet", ct.c_size_t), ("MaxWorkingSet", ct.c_size_t),
        ("ActiveLimit", d), ("Affinity", ct.c_size_t), ("Priority", d), ("Scheduling", d)]

class JobLimits(ct.Structure):
    _fields_ = [("Basic", BasicLimits), ("IOCounters", ct.c_ulonglong * 6),
        ("ProcessMemory", ct.c_size_t), ("JobMemory", ct.c_size_t),
        ("PeakProcess", ct.c_size_t), ("PeakJob", ct.c_size_t)]

class JobPids(ct.Structure):
    _fields_ = [("Assigned", d), ("Listed", d), ("Pids", ct.c_size_t * 256)]

class Accounting(ct.Structure):
    _fields_ = [("Times", ct.c_longlong * 4), ("Faults", d), ("Total", d),
        ("Active", d), ("Terminated", d)]

def check(ok):
    if not ok:
        raise ct.WinError(ct.get_last_error())

class PrivateJob:
    def __init__(self):
        self.job = create_job(None, None)
        check(self.job)
        limits = JobLimits()
        limits.Basic.Flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        check(set_job(self.job, 9, ct.byref(limits), ct.sizeof(limits)))

    def pids(self):
        state = JobPids()
        check(query_job(self.job, 3, ct.byref(state), ct.sizeof(state), None))
        return [int(p) for p in state.Pids[:state.Listed] if p]

    def start_browser(self, args, env):
        process, thread, pid, _ = _winapi.CreateProcess(
            args[0], subprocess.list2cmdline(args), None, None, False, 0x08000004,
            env, str(Path(args[0]).parent), subprocess.STARTUPINFO())
        try:
            check(assign_job(self.job, process))
            check(resume_thread(thread) != 0xffffffff)
        except BaseException:
            _winapi.TerminateProcess(process, 1)
            _winapi.CloseHandle(process)
            raise
        finally:
            _winapi.CloseHandle(thread)
        return int(pid), process

    def finish(self):
        before = self.pids()
        if before:
            check(kill_job(self.job, 0))
        deadline = time.monotonic() + 7
        while True:
            accounting = Accounting()
            check(query_job(self.job, 1, ct.byref(accounting), ct.sizeof(accounting), None))
            active = int(accounting.Active)
            if active == 0 or time.monotonic() >= deadline:
                break
            time.sleep(0.1)
        remaining = self.pids()
        _winapi.CloseHandle(self.job)
        return {"terminatedMembers": before, "active": active, "remaining": remaining}

def fg():
    return int(foreground_window() or 0)

def at(point):
    child = window_at(wt.POINT(*map(round, point)))
    return int(root_window(child, 2) or child or 0)

def pid_for(hwnd):
    pid = d()
    window_owner(hwnd, ct.byref(pid))
    return pid.value

def bounds(hwnd):
    rect = wt.RECT()
    check(window_rect(hwnd, ct.byref(rect)))
    return rect.left, rect.top, rect.right, rect.bottom

latest = {}
pending = {"trial": 0}
fixture = (test_dir / "fixtures" / "gecko.html").read_text(encoding="utf-8-sig").replace("__DOGFOOD_TITLE__", title)

class Handler(http.server.BaseHTTPRequestHandler):
    def answer(self, contents, content_type):
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(contents)))
        self.end_headers()
        self.wfile.write(contents)

    def do_GET(self):
        if self.path == "/":
            self.answer(fixture.encode(), "text/html; charset=utf-8")
        elif self.path == "/control":
            self.answer(json.dumps(pending).encode(), "application/json")
        else:
            self.send_error(404)

    def do_POST(self):
        global latest
        if self.path != "/state":
            self.send_error(404)
            return
        info = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if info.get("title") == title and info.get("sequence", 0) > latest.get("sequence", 0):
            latest = info
        self.answer(b"ok", "text/plain")

    def log_message(self, *args):
        pass

class MCP:
    def __init__(self, mode, job, scratch):
        env = {k:v for k,v in os.environ.items()
            if not k.startswith(("PAOTUI_", "COMPUTER_"))
            and k not in {"CLAUDE_PLUGIN_ROOT", "PLUGIN_ROOT", "CLAUDE_PLUGIN_DATA", "PLUGIN_DATA"}}
        env.update(PLUGIN_DATA=str(scratch / "plugin-data"), PAOTUI_TAKEOVER=mode,
            PAOTUI_CALL_TIMEOUT_MS="12000", PAOTUI_AX_TIMEOUT_MS="7500",
            npm_config_cache=str(scratch / "npm-cache"))
        self.stderr = (scratch / f"mcp-{mode}.stderr.txt").open("w", encoding="utf-8")
        self.process = subprocess.Popen([node, repo / "server/index.mjs"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr,
            creationflags=0x08000000, cwd=repo, env=env, encoding="utf-8", bufsize=1)
        self.responses = Queue()
        self.req_id = 0
        self.mode = mode
        try:
            check(assign_job(job.job, int(self.process._handle)))
            threading.Thread(target=self.read, daemon=True).start()
            self.initialize = self.request("initialize", {
                "protocolVersion":"2025-06-18", "capabilities":{},
                "clientInfo":{"name":"scratch-waterfox-dogfood","version":"1"}})
            self.send("notifications/initialized", {})
        except BaseException:
            self.process.kill()
            self.close()
            raise

    def read(self):
        try:
            for line in self.process.stdout:
                self.responses.put(json.loads(line))
        except Exception as error:
            self.responses.put({"fatal": str(error)})
        finally:
            self.responses.put({"fatal": "MCP stdout closed"})

    def send(self, method, params, id=None):
        message = {"jsonrpc": "2.0", "method":method, "params":params}
        if id is not None:
            message["id"] = id
        self.process.stdin.write(json.dumps(message) + "\n")
        self.process.stdin.flush()

    def request(self, method, params):
        self.req_id += 1
        self.send(method, params, self.req_id)
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            try:
                packet = self.responses.get(timeout=min(0.5, max(0.01, deadline - time.monotonic())))
            except Empty:
                continue
            if "fatal" in packet:
                raise RuntimeError(packet["fatal"])
            if packet.get("id") == self.req_id:
                if "error" in packet:
                    raise RuntimeError(json.dumps(packet["error"]))
                return packet["result"]
        raise TimeoutError(f"{self.mode} MCP timed out on {method} {params}")

    def call(self, name, **args):
        result = self.request("tools/call", {"name":name, "arguments":args})
        text = "\n".join(item["text"] for item in result.get("content", []) if item["type"] == "text")
        return {"error":bool(result.get("isError")), "text":text}

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=4)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=4)
        finally:
            self.stderr.close()

# Input here only makes the two owned test windows foreground for setup.
class MouseInput(ct.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG), ("data", d), ("flags", d),
        ("time", d), ("extra", ct.c_size_t)]

class Input(ct.Structure):
    _fields_ = [("type", d), ("mouse", MouseInput)]

set_cursor = api(u32, "SetCursorPos", b, [ct.c_int, ct.c_int])
get_cursor = api(u32, "GetCursorPos", b, [ct.POINTER(wt.POINT)])
send_input = api(u32, "SendInput", wt.UINT, [wt.UINT, ct.POINTER(Input), ct.c_int])

def pump(guard, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        guard.update()
        time.sleep(0.025)

def focus_owned(guard, hwnd, pid):
    assert window_valid(hwnd) and pid_for(hwnd) == pid
    set_foreground(hwnd)
    pump(guard, 0.15)
    if fg() != hwnd:
        left, top, right, bottom = bounds(hwnd)
        point = ((left + right)//2, bottom - min(38, (bottom - top)//3))
        assert at(point) == hwnd, "Scratch focus point must be in the owned window"
        check(set_cursor(*point))
        position = wt.POINT()
        check(get_cursor(ct.byref(position)))
        assert at((position.x, position.y)) == hwnd and pid_for(hwnd) == pid
        events = (Input * 2)(Input(0, MouseInput(0, 0, 0, 2, 0, 0)), Input(0, MouseInput(0, 0, 0, 4, 0, 0)))
        check(send_input(2, events, ct.sizeof(Input)) == 2)
        pump(guard, 0.22)
    assert fg() == hwnd, "Windows did not focus the owned fixture window"

def prepare(guard, focus=None, *, full=False, exposed=False, full_card=False, vals=None):
    global pending
    trial = pending["trial"] + 1
    pending = {"trial":trial, "focus":focus, "full":full, "exposed":exposed, "full_card":full_card, "vals":vals or {}}
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        pump(guard, 0.08)
        if latest.get("trial") == trial:
            return
    raise RuntimeError("The fixture page did not acknowledge the new trial")

def run_fixture(job, scratch, browser):
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    guard = None
    clients = []
    try:
        profile = scratch / "profile"
        profile.mkdir()
        for name in ("roaming", "local", "browser-temp"):
            (scratch / name).mkdir()
        prefs = {
            "browser.shell.checkDefaultBrowser":False,
            "browser.aboutwelcome.enabled":False,
            "browser.startup.homepage_override.mstone":"ignore",
            "browser.startup.page":0, "browser.newtabpage.enabled":False,
        }
        (profile / "user.js").write_text("\n".join(f"user_pref({json.dumps(k)}, {json.dumps(v)});" for k,v in prefs.items()), encoding="utf-8")
        dist = browser.parent / "distribution"
        dist.mkdir(exist_ok=True)
        policies = {"DisableAppUpdate":True, "DontCheckDefaultBrowser":True,
            "DisableTelemetry":True, "OverrideFirstRunPage":"", "OverridePostUpdatePage":""}
        (dist / "policies.json").write_text(json.dumps({"policies":policies}), encoding="utf-8")
        env = dict(os.environ, MOZ_NO_REMOTE="1", MOZ_CRASHREPORTER_DISABLE="1",
            APPDATA=str(scratch / "roaming"), LOCALAPPDATA=str(scratch / "local"),
            TEMP=str(scratch / "browser-temp"), TMP=str(scratch / "browser-temp"))
        url = f"http://127.0.0.1:{server.server_address[1]}/"
        launcher, process = job.start_browser([str(browser), "-profile", str(profile), "-no-remote", "-url", url], env)
        _winapi.CloseHandle(process)
        print(f"Opened Waterfox launcher {launcher} with a private profile on {url}", flush=True)

        refuse = MCP("refuse", job, scratch)
        clients.append(refuse)

        def read(client, method, **args):
            result = client.call(method, **args)
            assert not result["error"], result["text"]
            return json.JSONDecoder().raw_decode(result["text"].lstrip())[0]

        windows = read(refuse, "list_windows", title=title, wait=10000)
        assert len(windows) == 1 and windows[0]["pid"] in job.pids(), "Could not identify the scratch Waterfox window"
        target, pid = windows[0]["id"], windows[0]["pid"]
        hwnd = int(target)
        assert pid_for(hwnd) == pid
        width, height = u32.GetSystemMetrics(0), u32.GetSystemMetrics(1)
        check(set_window(hwnd, -1, 26, 58, min(915, width-180), min(770, height-110), 0x0050))
        guard = tk.Tk()
        guard.title("Owned cover " + title)
        guard.geometry(f"125x88+{width-150}+35")
        guard.attributes("-topmost", True)
        tk.Label(guard, text="Owned test cover").pack(fill="both", expand=True)
        guard.update()
        guard_hwnd = int(root_window(guard.winfo_id(), 2))
        focus_owned(guard, guard_hwnd, os.getpid())
        focus_owned(guard, hwnd, pid)
        prepare(guard)

        def find(client, name, role=None):
            filters = {"role":role} if role else {}
            hits = read(client, "ax_find", target=target, title=name, exact=True, **filters)
            return hits[0]["ref"] if hits else None

        for _ in range(15):
            if latest["visibility"] == "visible" and find(refuse, "Dogfood Button"):
                break
            pump(guard, 0.35)
        ref = find(refuse, "Dogfood Button")
        assert ref, "The selected fixture tab must expose its controls through UI Automation"
        attrs = dict(read(refuse, "ax_element", ref=ref, attributes=True)["attributes"])
        assert attrs["FrameworkId"] == "STRING(Gecko)", attrs

        def trial(client, method, name, *, ref=None, role=None, focus=None, full=False, exposed=False, full_card=False,
                vals=None, front=hwnd, mis_scope=False, **args):
            focus_owned(guard, front, pid if front == hwnd else os.getpid())
            prepare(guard, focus, full=full, exposed=exposed, full_card=full_card, vals=vals)
            ref = ref or find(client, name, role)
            if mis_scope:
                parent = read(client, "ax_element", ref=ref, parent=True)["parent"]["ref"]
                hits = read(client, "ax_find", target=str(guard_hwnd), within=parent, title=name, exact=True)
                assert any(item["ref"] == ref for item in hits), "The mismatched subtree lookup must return the same ref"
            assert ref and fg() == front and pid_for(hwnd) == pid
            if focus and front == hwnd:
                assert latest["active"] == focus, "Unexpected starting focus in the page"
            result = client.call(method, ref=ref, **args)
            pump(guard, 0.55)
            events = latest["events"]
            output = {"ref":ref, "reply":result["text"], "error":result["error"], "values":latest["vals"],
                "pointer": [e["id"] for e in events if e["type"] == "pointerdown"],
                "clicks":[e["id"] for e in events if e["type"] == "click"],
                "inputs":[e["id"] for e in events if e["type"] == "input"],
                "hash":latest["hash"], "checked":latest["checked"],
                "activations":latest["activations"], "foreground":fg()}
            print(method, name, json.dumps(output), flush=True)
            return output

        plain = trial(refuse, "element_click", "Dogfood Button", front=guard_hwnd, takeover=False)
        assert not plain["error"] and plain["clicks"] == ["plain"] and plain["foreground"] == guard_hwnd
        covered = trial(refuse, "element_click", "Dogfood Covered", front=guard_hwnd, takeover=False, full=True)
        assert not covered["error"] and "No checked pointer point" in covered["reply"]
        assert covered["pointer"] == covered["clicks"] == ["overlay"]
        denied = trial(refuse, "element_click", "Dogfood Covered", front=guard_hwnd, takeover=True, full=True)
        assert denied["error"] and "Expose the intended element and retry element_click with takeover: false." in denied["reply"]
        assert not denied["pointer"] and denied["foreground"] == guard_hwnd
        recovered = trial(refuse, "element_click", "Dogfood Covered", front=guard_hwnd, takeover=False, exposed=True)
        assert not recovered["error"] and recovered["clicks"] == ["covered"] and recovered["foreground"] == guard_hwnd

        row = trial(refuse, "element_click", "Dogfood Row", front=guard_hwnd, takeover=False)
        assert "child" not in row["pointer"] + row["clicks"]
        assert not row["error"]
        disabled = trial(refuse, "element_click", "Dogfood Disabled", front=guard_hwnd, takeover=False)
        assert disabled["error"] and "disabled" in disabled["reply"] and not disabled["pointer"]
        disabled_press = trial(refuse, "element_press", "Dogfood Disabled", front=guard_hwnd)
        assert disabled_press["error"] and not disabled_press["clicks"] and disabled_press["foreground"] == guard_hwnd

        caption = trial(refuse, "element_click", "Dogfood Caption", role="group", front=guard_hwnd, takeover=False)
        assert caption["error"] and not caption["checked"] and not caption["pointer"]
        checkbox = trial(refuse, "element_click", "Dogfood Checkbox", role="checkbox", front=guard_hwnd, takeover=False)
        assert not checkbox["error"] and checkbox["checked"] and checkbox["clicks"] == ["check"]
        picture = trial(refuse, "element_click", "Dogfood Thumbnail", role="image", front=guard_hwnd, takeover=False)
        assert picture["error"] and "use element_press on" in picture["reply"] and not picture["hash"] and not picture["pointer"]
        opened = trial(refuse, "element_press", "Dogfood Linked Image", role="link")
        assert not opened["error"] and opened["hash"] == "#image-destination" and opened["clicks"] == ["imageLink"]
        linked = trial(refuse, "element_click", "Dogfood Linked Image", role="link", front=guard_hwnd, takeover=False)
        assert not linked["error"] and linked["hash"] == "#image-destination" and linked["foreground"] == guard_hwnd

        for name, role, element in (("Dogfood Preview", "image", "preview"), ("Dogfood Gallery", "group", "gallery")):
            activated = trial(refuse, "element_press", name, role=role)
            assert not activated["error"] and activated["activations"][element] == 1
            assert sum(activated["activations"].values()) == 1
            clicked = trial(refuse, "element_click", name, role=role, front=guard_hwnd, takeover=False)
            assert not clicked["error"] and clicked["activations"][element] == 1
            assert sum(clicked["activations"].values()) == 1 and clicked["foreground"] == guard_hwnd

        press = trial(refuse, "element_press", "Dogfood Press", front=guard_hwnd, mis_scope=True)
        assert press["error"] and "foreground" in press["reply"] and press["foreground"] == guard_hwnd and not press["clicks"]
        write = trial(refuse, "element_set_value", "Dogfood Value", role="textfield",
            front=guard_hwnd, vals={"value":"before"}, value="new", mis_scope=True)
        assert write["error"] and write["foreground"] == guard_hwnd and write["values"]["value"] == "before"
        assert not write["inputs"] and not write["pointer"]

        pressed = trial(refuse, "element_press", "Dogfood Press")
        assert not pressed["error"] and pressed["clicks"] == ["press"]
        written = trial(refuse, "element_set_value", "Dogfood Value", role="textfield",
            vals={"value":"before"}, value="new")
        assert not written["error"] and written["reply"].startswith("value set on ") and written["values"]["value"] == "new"
        assert written["inputs"] == ["value"] and not written["pointer"]

        readonly = trial(refuse, "element_set_value", "Dogfood Readonly", role="textfield", value="new")
        assert readonly["error"] and "read-only" in readonly["reply"] and not readonly["inputs"]
        assert readonly["values"]["readonly"] == "retained"
        unchanged = trial(refuse, "element_set_value", "Dogfood Readonly", role="textfield", value="retained")
        assert not unchanged["error"] and "No write was needed" in unchanged["reply"] and not unchanged["inputs"]
        unsupported = trial(refuse, "element_set_value", "Dogfood Button", role="button", value="new")
        assert unsupported["error"] and "does not expose a writable value" in unsupported["reply"]
        assert not unsupported["inputs"] and not unsupported["clicks"]

        takeover = MCP("fallback", job, scratch)
        clients.append(takeover)
        for name in ("Dogfood Covered", "Dogfood List"):
            click = trial(takeover, "element_click", name, takeover=True, full=True)
            assert not click["error"]
            if name == "Dogfood Covered":
                assert "No checked pointer point" in click["reply"] and click["pointer"] == click["clicks"] == ["overlay"]
            elif "No checked pointer point" not in click["reply"]:
                assert not {"overlay", "child"}.intersection(click["pointer"] + click["clicks"])
        disabled = trial(takeover, "element_click", "Dogfood Disabled", takeover=True)
        assert disabled["error"] and not disabled["pointer"]

        linked = trial(takeover, "element_click", "Dogfood Linked Image", role="link", takeover=True)
        assert not linked["error"] and linked["hash"] == "#image-destination"

        for client, use_takeover, front in ((refuse, False, guard_hwnd), (takeover, True, hwnd)):
            card = trial(client, "element_click", "Dogfood Gallery Card", role="group", front=front, takeover=use_takeover)
            assert not card["error"] and card["pointer"] == card["clicks"] == ["card"] and card["foreground"] == front
            assert (card["activations"]["card"], card["activations"]["cardPhoto"]) == (1, 0)

            blocked = trial(client, "element_click", "Dogfood Gallery Card", role="group", front=front,
                takeover=use_takeover, full_card=True)
            assert not blocked["error"] and "No checked pointer point" in blocked["reply"]
            assert blocked["pointer"] == blocked["clicks"] == ["cardPhoto"] and blocked["foreground"] == front
            assert (blocked["activations"]["card"], blocked["activations"]["cardPhoto"]) == (0, 1)

            recovered = trial(client, "element_press", "Dogfood Gallery Card", ref=blocked["ref"], full_card=True)
            assert not recovered["error"] and recovered["clicks"] == ["card"] and not recovered["pointer"]
            assert (recovered["activations"]["card"], recovered["activations"]["cardPhoto"]) == (1, 0)

        background_group = trial(refuse, "element_type", "Dogfood Typing Container", front=guard_hwnd,
            vals={"decoy":"keep"}, text="wrong", takeover=False)
        assert background_group["error"] and "perform the action manually" in background_group["reply"]
        assert "retry" not in background_group["reply"] and not background_group["inputs"]

        group = trial(takeover, "element_type", "Dogfood Typing Container", focus="decoy",
            vals={"decoy":"keep"}, text="wrong", takeover=True)
        assert not group["error"] and group["reply"].startswith("element_type: sent")
        assert "Verification warning:" in group["reply"] and "focus" in group["reply"].lower()
        assert group["values"]["decoy"] in ("keep", "keepwrong") and len(group["inputs"]) <= 1
        background_type = trial(refuse, "element_type", "Dogfood Type", role="textfield", focus="decoy",
            front=guard_hwnd, vals={"decoy":"keep"}, text="wrong", takeover=False)
        assert background_type["error"] and "Ask the user to perform the action manually" in background_type["reply"]
        assert background_type["foreground"] == guard_hwnd and not background_type["inputs"]

        typed = trial(takeover, "element_type", "Dogfood Type", role="textfield", focus="decoy",
            vals={"decoy":"keep"}, text="correct", takeover=True)
        assert not typed["error"] and typed["values"]["typing"] == "correct" and typed["values"]["decoy"] == "keep"
        assert set(typed["inputs"]) == {"typing"}
    finally:
        for client in clients:
            client.close()
        if guard:
            guard.destroy()
        server.shutdown()
        server.server_close()

if __name__ == "__main__":
    installed = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(os.environ["ProgramFiles"]) / "Waterfox" / "waterfox.exe"
    if not installed.is_file() or not node:
        sys.exit("Usage: python test/live-gecko.py [path to installed waterfox.exe]")

    folder = tempfile.TemporaryDirectory(prefix="paotui-live-gecko-")
    try:
        scratch = Path(folder.name).resolve()
        assert scratch.parent == Path(tempfile.gettempdir()).resolve()
        browser = scratch / "browser" / installed.name
        shutil.copytree(installed.resolve().parent, browser.parent)
        # Reuse an existing cache read-only. The fixture installs into its temporary directory if needed.
        leaf = f"pi-natives-win32-{'arm64' if os.environ.get('PROCESSOR_ARCHITECTURE') == 'ARM64' else 'x64'}"
        cache = Path.home() / ".cache" / "paotui" / "node_modules" / "@oh-my-pi" / leaf
        if (cache / "package.json").is_file():
            shutil.copytree(cache, scratch / "plugin-data" / "node_modules" / "@oh-my-pi" / leaf)
        job = PrivateJob()
        try:
            run_fixture(job, scratch, browser)
        finally:
            cleanup = job.finish()
            print("Owned job cleanup", json.dumps(cleanup), flush=True)
            assert cleanup["active"] == 0 and not cleanup["remaining"]
    finally:
        # Job membership can reach zero just before Windows releases the copied images.
        for attempt in range(5):
            try:
                folder.cleanup()
                break
            except PermissionError:
                if attempt == 4:
                    raise
                time.sleep(0.4)
    print("Waterfox live regressions passed", flush=True)
