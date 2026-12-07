import assert from "node:assert/strict";
import test from "node:test";
import { cropScale, decodePng, encodePng, isUniform } from "../server/blank.mjs";
import { unblank } from "../server/tools.mjs";

const solid = (width, height, [r, g, b]) => {
	const rgba = Buffer.alloc(width * height * 4);
	for (let i = 0; i < rgba.length; i += 4) rgba.set([r, g, b, 255], i);
	return { width, height, rgba };
};

test("blank: PNG round trip keeps size and pixels", () => {
	const img = solid(17, 9, [10, 20, 30]);
	img.rgba.set([200, 1, 2, 255], (4 * 17 + 3) * 4);
	const back = decodePng(encodePng(img));
	assert.equal(back.width, 17);
	assert.equal(back.height, 9);
	assert.deepEqual([...back.rgba], [...img.rgba]);
});

test("blank: all five row filters reconstruct every supported colour type", () => {
	// 3x5 fixtures generated with Python zlib, one row per PNG filter in order.
	const pngs = [
		"iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAAAAAClGgl+AAAAHElEQVR4nGO4q5LN6BQRwZRa1s68s6KRJbWMEQBBxgZZ6FPCBwAAAABJRU5ErkJggg==",
		"iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAQAAAAqeJ4pAAAALklEQVR4nAEjANz/AN0ka7L5QAFCmrCwsLACZXaHmKm6A7l+vsbP1wRldhYWqRYu5BCCVB+tOwAAAABJRU5ErkJggg==",
		"iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAIAAAAPE8H1AAAANklEQVR4nGO4q5K96adD+zlRRqdZnzjAgCm1rH3Gyl2n77xl3ll3hLlHZO5SPRaQ2MKFlneiAQjFFXVJ0sYtAAAAAElFTkSuQmCC",
		"iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAYAAACAcVaiAAAAQUlEQVR4nGO4q5K96adD+znRmMWvGJ1mffJKgAKm1LL2GSt3nb7z9h+/AvPOuiOcJy/eevT68x8WFrCMzmkdEAAAGZgfmQIQ7EQAAAAASUVORK5CYII=",
	];
	for (const [index, png] of pngs.entries()) {
		const channels = index + 1;
		const pixels = [];
		for (let y = 0; y < 5; y++) {
			const sample = x => (y * 101 + x * 71 + y * x * 17 + 221) % 256;
			for (let x = 0; x < 3; x++) {
				const start = x * channels;
				const first = sample(start);
				const rgb = channels < 3 ? [first, first, first] : [first, sample(start + 1), sample(start + 2)];
				const alpha = channels % 2 === 0 ? sample(start + channels - 1) : 255;
				pixels.push(...rgb, alpha);
			}
		}
		assert.deepEqual(decodePng(Buffer.from(png, "base64")), { width: 3, height: 5, rgba: Buffer.from(pixels) });
	}
});

test("blank: frames that differ only in alpha are not uniform", () => {
	const img = solid(4, 4, [9, 9, 9]);
	img.rgba[3] = 0;
	assert.equal(isUniform(img), false);
});

test("blank: uniform frames are detected and a single different pixel is not uniform", () => {
	const img = solid(30, 20, [255, 255, 255]);
	assert.equal(isUniform(img), true);
	img.rgba[(5 * 30 + 7) * 4] = 0;
	assert.equal(isUniform(img), false);
});

test("blank: cropScale takes the window rectangle out of a display frame", () => {
	const screen = solid(40, 40, [0, 0, 255]);
	for (let y = 10; y < 20; y++) for (let x = 10; x < 30; x++) screen.rgba.set([255, 0, 0, 255], (y * 40 + x) * 4);
	const out = cropScale(screen, { x: 10, y: 10, width: 20, height: 10 }, 10, 5);
	assert.equal(out.width, 10);
	assert.equal(isUniform(out), true);
	assert.deepEqual([...out.rgba.subarray(0, 4)], [255, 0, 0, 255]);
});

test("blank: non-PNG bytes decode to undefined", () => {
	assert.equal(decodePng(Buffer.from("not a png")), undefined);
});

test("blank: truncated PNG decodes to undefined", () => {
	const png = encodePng(solid(8, 8, [1, 2, 3]));
	assert.equal(decodePng(png.subarray(0, 30)), undefined);
});

const white = { target: "7", data: encodePng(solid(20, 10, [255, 255, 255])), width: 20, height: 10 };
const screenPng = () => {
	const img = solid(100, 50, [0, 0, 255]);
	for (let y = 10; y < 20; y++) for (let x = 10; x < 30; x++) img.rgba.set(x < 20 ? [255, 0, 0, 255] : [0, 255, 0, 255], (y * 100 + x) * 4);
	return encodePng(img);
};
const probe = windows => () => ({
	listWindows: async () => windows,
	listDisplays: async () => [{ id: "1", x: 0, y: 0, width: 100, height: 50, pixelWidth: 100, pixelHeight: 50 }],
	capture: async () => ({ data: screenPng() }),
});
const win7 = { id: "7", app: "Electron", title: "E", x: 10, y: 10, width: 20, height: 10, focused: true };

test("unblank: a blank window nothing covers is rebuilt from screen pixels", async () => {
	const r = await unblank(probe([win7]), "7", white);
	assert.equal(r.usability, "usable");
	assert.match(r.note, /uses screen pixels from display 1/);
	assert.match(r.note, /Anything drawn over the window during the read would show/);
	const img = decodePng(r.frame.data);
	assert.equal(img.width, 20);
	assert.deepEqual([...img.rgba.subarray(0, 4)], [255, 0, 0, 255]);
	assert.deepEqual(r.pixels, img);
});

test("unblank: a covered window keeps its frame and names what covers it", async () => {
	const cover = { id: "9", app: "Task Manager", title: "TM", x: 15, y: 12, width: 1, height: 1 };
	const r = await unblank(probe([cover, win7]), "7", white);
	assert.equal(r.frame, white);
	assert.equal(r.usability, "blank-uncertain");
	assert.match(r.note, /Task Manager/);
});

test("unblank: a failed or locked display capture keeps the original frame", async () => {
	const failing = { ...probe([win7])(), capture: async () => { throw new Error("CaptureFailed: boom"); } };
	const r = await unblank(() => failing, "7", white);
	assert.equal(r.frame, white);
	assert.match(r.note, /CaptureFailed/);
	const locked = { ...probe([win7])(), capture: async () => ({ data: screenPng(), screenLocked: true }) };
	assert.equal((await unblank(() => locked, "7", white)).frame, white);
});

test("unblank: a window that moves or gets covered during the capture keeps its frame", async () => {
	let n = 0;
	const cover = { id: "9", app: "Toast", title: "T", x: 12, y: 12, width: 1, height: 1 };
	const racing = { ...probe([win7])(), listWindows: async () => (n++ === 0 ? [win7] : [cover, win7]) };
	const r = await unblank(() => racing, "7", white);
	assert.equal(r.frame, white);
});

test("unblank: locked, covered or non-window targets are left alone", async () => {
	assert.equal((await unblank(probe([win7]), "7", { ...white, screenLocked: true })).note, undefined);
	assert.equal((await unblank(probe([win7]), "7", { ...white, covered: true })).note, undefined);
	assert.equal((await unblank(probe([win7]), "display:1", white)).note, undefined);
});

test("unblank: invisible maximized borders do not shift the screen pixels", async () => {
	const max = { ...win7, x: -8, y: -8, width: 116, height: 66 };
	const frame = { ...white, data: encodePng(solid(100, 50, [255, 255, 255])), sourceWidth: 100, sourceHeight: 50 };
	const offDisplayCover = { id: "9", x: -8, y: -8, width: 100, height: 8 };
	const screen = solid(100, 50, [0, 0, 255]);
	screen.rgba.set([255, 0, 0, 255], 0);
	screen.rgba.set([0, 255, 0, 255], screen.rgba.length - 4);
	const base = probe([offDisplayCover, max])();
	const r = await unblank(() => ({ ...base, capture: async () => ({ data: encodePng(screen) }) }), "7", frame);
	const img = decodePng(r.frame.data);
	assert.deepEqual([...img.rgba.subarray(0, 4)], [255, 0, 0, 255]);
	assert.deepEqual([...img.rgba.subarray(-4)], [0, 255, 0, 255]);
});

const maximizedAboveTaskbar = { ...win7, x: -8, y: -8, width: 116, height: 56 };
const maximizedFrame = {
	...white,
	width: 100,
	height: 40,
	data: encodePng(solid(100, 40, [255, 255, 255])),
	sourceWidth: 100,
	sourceHeight: 40,
};
const taskbar = { id: "9", app: "Windows Explorer", x: 0, y: 40, width: 100, height: 10 };

test("unblank: a taskbar touching only the maximized border allows substitution", async () => {
	const r = await unblank(probe([taskbar, maximizedAboveTaskbar]), "7", maximizedFrame);
	assert.notEqual(r.frame, maximizedFrame);
	assert.match(r.note, /uses screen pixels/);
	const img = decodePng(r.frame.data);
	assert.equal(img.height, 40);
	assert.deepEqual([...img.rgba.subarray(-4)], [0, 0, 255, 255]);
});

test("unblank: a taskbar covering one row of maximized content prevents substitution", async () => {
	const raisedTaskbar = { ...taskbar, y: 39 };
	const r = await unblank(probe([raisedTaskbar, maximizedAboveTaskbar]), "7", maximizedFrame);
	assert.equal(r.frame, maximizedFrame);
	assert.match(r.note, /Windows Explorer/);
});

test("blank: corrupt compressed PNG data decodes to undefined", () => {
	const png = encodePng(solid(8, 8, [1, 2, 3]));
	png.fill(0, 41, 44); // First compressed bytes of IDAT.
	assert.equal(decodePng(png), undefined);
});

test("unblank: only uniform window images open the probe", async () => {
	let opened = 0;
	const open = () => { opened++; return probe([win7])(); };
	const nonuniform = { ...white, data: screenPng() };
	assert.equal((await unblank(open, "display:1", white)).frame, white);
	assert.equal((await unblank(open, "7", nonuniform)).frame, nonuniform);
	assert.equal(opened, 0);
	await unblank(open, "7", white);
	assert.equal(opened, 1);
});

test("unblank: probe setup, list and decode failures preserve the original", async () => {
	const reject = async () => { throw new Error("PermissionDenied: unavailable"); };
	const base = probe([win7])();
	const broken = [
		reject,
		() => ({ ...base, listWindows: reject }),
		() => ({ ...base, listDisplays: reject }),
		() => {
			let lists = 0;
			return { ...base, listWindows: () => lists++ === 0 ? [win7] : reject() };
		},
		() => ({ ...base, capture: async () => ({ data: Buffer.from("not a PNG") }) }),
	];
	for (const open of broken) {
		const r = await unblank(open, "7", white);
		assert.equal(r.frame, white);
		assert.match(r.note, /failed|could not be decoded/);
	}
});

test("unblank: a cancelled or timed-out probe rejects", async () => {
	for (const message of ["Cancelled: caller stopped", "UserStopped: Escape", "Timeout: capture expired", "native desktop operation did not complete"]) {
		const error = new Error(message);
		await assert.rejects(unblank(async () => { throw error; }, "7", white), error);
	}
});

test("unblank: a truly solid window keeps the original capture", async () => {
	const screen = solid(100, 50, [255, 255, 255]);
	screen.rgba.set([255, 0, 0, 255], 0); // Outside the window.
	const base = probe([win7])();
	const r = await unblank(() => ({ ...base, capture: async () => ({ data: encodePng(screen) }) }), "7", white);
	assert.equal(r.frame, white);
	assert.match(r.note, /may be its real content/);
});

test("unblank: visible pixels keep their offsets at a clipped edge", async () => {
	const bounds = { ...win7, x: -5, y: 0 };
	const screen = solid(100, 50, [0, 0, 255]);
	screen.rgba.set([255, 0, 0, 255], 4);
	const base = probe([bounds])();
	const r = await unblank(() => ({ ...base, capture: async () => ({ data: encodePng(screen) }) }), "7", white);
	const img = decodePng(r.frame.data);
	const pixel = x => [...img.rgba.subarray(x * 4, (x + 1) * 4)];
	assert.deepEqual(pixel(4), [255, 255, 255, 255]);
	assert.deepEqual(pixel(5), [0, 0, 255, 255]);
	assert.deepEqual(pixel(6), [255, 0, 0, 255]);
	assert.deepEqual(pixel(7), [0, 0, 255, 255]);
});

test("unblank: a window too far past the display keeps its original", async () => {
	const wide = { ...win7, x: -17, width: 100 };
	const frame = { ...white, sourceWidth: 100, sourceHeight: 10 };
	const r = await unblank(probe([wide]), "7", frame);
	assert.equal(r.frame, frame);
	assert.match(r.note, /too far past the display/);
});

test("unblank: bounds more than 24 pixels from the capture keep the original", async () => {
	const frame = { ...white, sourceWidth: 45, sourceHeight: 10 };
	const r = await unblank(probe([win7]), "7", frame);
	assert.equal(r.frame, frame);
	assert.match(r.note, /disagree/);
});
