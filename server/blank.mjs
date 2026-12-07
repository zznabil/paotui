// Blank window captures (issue #22): GPU-composited windows (Electron, Chromium,
// some WinUI apps) can come back from window capture as one flat colour. This
// module decodes the PNG the addon returns, detects a uniform frame, and builds
// a replacement from display pixels at the window's bounds.

import { deflateSync, inflateSync } from "node:zlib";

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function pngDimensions(bytes) {
	const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buf.length < 33 || !buf.subarray(0, 8).equals(SIG) ||
		buf.readUInt32BE(8) !== 13 || buf.toString("ascii", 12, 16) !== "IHDR") return undefined;
	const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20);
	return width && height ? { width, height } : undefined;
}

/** RGBA pixels of an 8-bit, non-interlaced PNG (colour types 0, 2, 4, 6); undefined for anything else. */
export function decodePng(bytes) {
	const buf = Buffer.from(bytes);
	if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) return undefined;
	let pos = 8;
	let width = 0, height = 0, depth = 0, type = 0, interlace = 0;
	const idat = [];
	while (pos + 8 <= buf.length) {
		const len = buf.readUInt32BE(pos);
		const kind = buf.toString("latin1", pos + 4, pos + 8);
		if (pos + 12 + len > buf.length) return undefined;
		const data = buf.subarray(pos + 8, pos + 8 + len);
		if (kind === "IHDR") {
			if (data.length < 13) return undefined;
			width = data.readUInt32BE(0);
			height = data.readUInt32BE(4);
			depth = data[8];
			type = data[9];
			interlace = data[12];
		} else if (kind === "IDAT") idat.push(data);
		else if (kind === "IEND") break;
		pos += 12 + len;
	}
	const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type];
	if (!width || !height || depth !== 8 || interlace !== 0 || !channels) return undefined;
	const stride = width * channels;
	const expected = height * (stride + 1);
	let raw;
	try {
		raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected });
	} catch {
		return undefined;
	}
	if (raw.length !== expected) return undefined;
	const out = Buffer.alloc(width * height * 4);
	let prev = Buffer.alloc(stride);
	for (let y = 0; y < height; y++) {
		const start = y * (stride + 1);
		// Reconstruct directly in the inflated buffer. Buffer writes wrap to 8 bits.
		const line = raw.subarray(start + 1, start + 1 + stride);
		switch (raw[start]) {
			case 1:
				for (let i = channels; i < stride; i++) line[i] += line[i - channels];
				break;
			case 2:
				for (let i = 0; i < stride; i++) line[i] += prev[i];
				break;
			case 3:
				for (let i = 0; i < channels; i++) line[i] += prev[i] >> 1;
				for (let i = channels; i < stride; i++) line[i] += (line[i - channels] + prev[i]) >> 1;
				break;
			case 4:
				for (let i = 0; i < channels; i++) line[i] += prev[i];
				for (let i = channels; i < stride; i++) {
					const a = line[i - channels], b = prev[i], c = prev[i - channels];
					const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
					line[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
				}
				break;
		}
		const dest = y * width * 4;
		if (channels === 4) line.copy(out, dest);
		else {
			for (let x = 0; x < width; x++) {
				const s = x * channels, d = dest + x * 4;
				out[d] = line[s];
				out[d + 1] = channels === 3 ? line[s + 1] : line[s];
				out[d + 2] = channels === 3 ? line[s + 2] : line[s];
				out[d + 3] = channels === 2 ? line[s + 1] : 255;
			}
		}
		prev = line;
	}
	return { width, height, rgba: out };
}

/** True when every pixel is within `tolerance` of the first one on each channel, alpha included. */
export function isUniform(img, tolerance = 2, rect = img) {
	const p = img.rgba;
	const { x = 0, y = 0, width, height } = rect;
	const first = (y * img.width + x) * 4;
	for (let row = y; row < y + height; row++) {
		const start = (row * img.width + x) * 4;
		for (let i = start; i < start + width * 4; i++) {
			if (Math.abs(p[i] - p[first + i % 4]) > tolerance) return false;
		}
	}
	return true;
}

let crcTable;
function crc32(buf) {
	crcTable ??= Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	let c = 0xffffffff;
	for (const byte of buf) c = crcTable[(c ^ byte) & 255] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(kind, data) {
	const head = Buffer.alloc(8);
	head.writeUInt32BE(data.length, 0);
	head.write(kind, 4, "latin1");
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
	return Buffer.concat([head, data, crc]);
}

/** An RGBA PNG (filter 0 rows). */
export function encodePng({ width, height, rgba }) {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const rows = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) rgba.copy(rows, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
	return Buffer.concat([SIG, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** The `rect` of `img` (pixel units, clamped), box-sampled to width x height. */
export function cropScale(img, rect, width, height) {
	const out = Buffer.alloc(width * height * 4);
	const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y);
	const x1 = Math.min(img.width, rect.x + rect.width), y1 = Math.min(img.height, rect.y + rect.height);
	const sx = (x1 - x0) / width, sy = (y1 - y0) / height;
	for (let y = 0; y < height; y++) {
		const ya = y0 + Math.floor(y * sy), yb = Math.max(ya + 1, Math.min(y1, y0 + Math.floor((y + 1) * sy)));
		for (let x = 0; x < width; x++) {
			const xa = x0 + Math.floor(x * sx), xb = Math.max(xa + 1, Math.min(x1, x0 + Math.floor((x + 1) * sx)));
			let r = 0, g = 0, b = 0, a = 0, n = 0;
			for (let yy = ya; yy < yb; yy++)
				for (let xx = xa; xx < xb; xx++) {
					const i = (yy * img.width + xx) * 4;
					r += img.rgba[i]; g += img.rgba[i + 1]; b += img.rgba[i + 2]; a += img.rgba[i + 3]; n++;
				}
			const o = (y * width + x) * 4;
			out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
		}
	}
	return { width, height, rgba: out };
}
