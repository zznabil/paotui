import { decodePng, encodePng } from "./blank.mjs";

const TOLERANCE = 2;
const TILE_BYTES = 32 * 4;
const PADDING = 4;
const MAX_CROP_FRACTION = 0.6;

function bounds(before, after) {
	const { width, height } = after;
	const stride = width * 4;
	let left = width, top = height, right = 0, bottom = 0;
	for (let y = 0; y < height; y++) {
		const start = y * stride, end = start + stride;
		const a = before.rgba.subarray(start, end), b = after.rgba.subarray(start, end);
		if (a.equals(b)) continue;
		for (let tile = 0; tile < stride; tile += TILE_BYTES) {
			const limit = Math.min(stride, tile + TILE_BYTES);
			if (a.subarray(tile, limit).equals(b.subarray(tile, limit))) continue;
			for (let i = tile; i < limit; i += 4) {
				if (Math.abs(a[i] - b[i]) <= TOLERANCE
					&& Math.abs(a[i + 1] - b[i + 1]) <= TOLERANCE
					&& Math.abs(a[i + 2] - b[i + 2]) <= TOLERANCE
					&& Math.abs(a[i + 3] - b[i + 3]) <= TOLERANCE) continue;
				const x = i / 4;
				left = Math.min(left, x);
				right = Math.max(right, x + 1);
				top = Math.min(top, y);
				bottom = y + 1;
			}
		}
		// The bounds can only grow, so a large update need not scan the remaining rows.
		if (right && (right - left) * (bottom - top) > width * height * MAX_CROP_FRACTION) return { full: true };
	}
	if (!right) return {};
	const x = Math.max(0, left - PADDING), y = Math.max(0, top - PADDING);
	const rect = {
		x, y,
		width: Math.min(width, right + PADDING) - x,
		height: Math.min(height, bottom + PADDING) - y,
	};
	return rect.width * rect.height > width * height * MAX_CROP_FRACTION ? { full: true } : { rect };
}

/** Compare two full PNGs in the same input coordinate frame, reusing decoded after pixels if available. */
export function screenshotDelta(before, after, width, height, afterPixels) {
	let a, b;
	try {
		a = decodePng(before);
		if (a?.width !== width || a.height !== height) return { unreadable: true };
		if (Buffer.compare(before, after) === 0) return {};
		b = afterPixels ?? decodePng(after);
	} catch {
		return { unreadable: true };
	}
	if (b?.width !== width || b.height !== height)
		return { unreadable: true };
	const result = bounds(a, b);
	if (!result.rect) return result;
	const rect = result.rect;
	const rowBytes = rect.width * 4;
	const rgba = Buffer.alloc(rowBytes * rect.height);
	for (let y = 0; y < rect.height; y++) {
		const start = ((rect.y + y) * width + rect.x) * 4;
		b.rgba.copy(rgba, y * rowBytes, start, start + rowBytes);
	}
	return { rect, data: encodePng({ ...rect, rgba }) };
}
