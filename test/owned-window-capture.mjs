// Preload in a live test's MCP children only. Do not send display pixels to the client.
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";

const file = process.env.PAOTUI_NATIVE_FILE;
const prefix = process.env.PAOTUI_FIXTURE_WINDOW_PREFIX;
if (!file || !isAbsolute(file) || !/^paotui-\d+-$/.test(prefix ?? "") || process.env.PAOTUI_TEST_ADDON)
	throw new Error("Live capture requires a fixture window prefix and an absolute path to a real addon");
const { DesktopSession } = createRequire(import.meta.url)(file);
for (const method of ["capture", "captureRegion", "observe"]) {
	const prototype = DesktopSession.prototype;
	const native = prototype[method];
	if (typeof native !== "function") throw new Error(`Fixture addon has no ${method}`);
	prototype[method] = async function (target, ...args) {
		const id = /^(?:window:)?(\d+)$/.exec(String(target))?.[1];
		if (!id || !(await this.listWindows()).some(w => String(w.id) === id && w.title.startsWith(prefix)))
			throw new Error("Live test capture is limited to its owned windows");
		return native.call(this, target, ...args);
	};
}
