// Geometry for native gestures: paths from lines, Bézier curves and arcs,
// sampled adaptively, and repeated placements (rings and grids).
//
// The native drag sends one pointer step per DRAG_STEP_MS, so the number of
// points sets the gesture's duration. Sampling therefore follows the pointer
// speed: long straight runs get few points, tight curves get more, and the
// total stays within MAX_POINTS.

export const DRAG_STEP_MS = 16;
export const MAX_POINTS = 512;
export const DEFAULT_SPEED = 1800; // px/s along the path
const MAX_TURN_DEG = 12; // finest angular step on curves
const MIN_SPACING = 2;

const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
const finite = (...xs) => xs.every(Number.isFinite);

function bad(message) {
	return new Error(`InvalidArguments: ${message}; nothing was sent`);
}

/** Dense points of one segment, starting after `from`. */
function dense(from, seg) {
	const out = [];
	const n = 64;
	switch (seg.type) {
		case "line": {
			if (!finite(seg.x, seg.y)) throw bad("line needs x and y");
			// The native drag does not interpolate: intermediate points carry the speed.
			const steps = Math.max(1, Math.ceil(dist(from, seg) / MIN_SPACING));
			for (let i = 1; i <= Math.min(steps, 2048); i++) {
				const t = i / Math.min(steps, 2048);
				out.push({ x: from.x + (seg.x - from.x) * t, y: from.y + (seg.y - from.y) * t });
			}
			break;
		}
		case "quad":
		case "bezier": {
			const [c1, c2] = seg.type === "quad" ? [seg.c1, seg.c1] : [seg.c1, seg.c2];
			if (!c1 || !c2 || !finite(c1.x, c1.y, c2.x, c2.y, seg.x, seg.y)) throw bad(`${seg.type} needs c1${seg.type === "bezier" ? ", c2" : ""}, x and y`);
			for (let i = 1; i <= n; i++) {
				const t = i / n, u = 1 - t;
				if (seg.type === "quad")
					out.push({ x: u * u * from.x + 2 * u * t * c1.x + t * t * seg.x, y: u * u * from.y + 2 * u * t * c1.y + t * t * seg.y });
				else
					out.push({
						x: u ** 3 * from.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t ** 3 * seg.x,
						y: u ** 3 * from.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t ** 3 * seg.y,
					});
			}
			break;
		}
		case "arc": {
			const { cx, cy, r, from: a0 = 0, to: a1 = 360, wobble = 0, lobes = 5 } = seg;
			if (!finite(cx, cy, r, a0, a1, wobble, lobes) || r <= 0) throw bad("arc needs cx, cy and r > 0 (from/to in degrees)");
			const steps = Math.max(8, Math.ceil(Math.abs(a1 - a0) / 2));
			for (let i = 0; i <= steps; i++) {
				const deg = a0 + ((a1 - a0) * i) / steps;
				const rad = (deg * Math.PI) / 180;
				const rr = r + wobble * Math.sin(lobes * rad);
				out.push({ x: cx + rr * Math.cos(rad), y: cy + rr * Math.sin(rad) });
			}
			break;
		}
		default:
			throw bad(`unknown segment type ${JSON.stringify(seg.type)} (line, quad, bezier, arc)`);
	}
	return out;
}

/**
 * Sample a path for the native drag. `speed` is pixels per second. Keeps every
 * corner and each segment end, drops points closer than the speed allows on
 * straight runs, and keeps points where the direction turns.
 */
export function samplePath(start, segments, { speed = DEFAULT_SPEED } = {}) {
	if (!Array.isArray(segments) || !segments.length) throw bad("segments must be a non-empty array");
	if (!(Number.isFinite(speed) && speed > 0)) throw bad("speed must be a positive number of pixels per second");
	const spacing = Math.max(MIN_SPACING, (speed * DRAG_STEP_MS) / 1000);
	let first = start;
	if (!first) {
		const s0 = segments[0];
		if (s0.type === "arc") first = dense({ x: 0, y: 0 }, s0)[0];
		else throw bad("start is required unless the path begins with an arc");
	}
	if (!finite(first.x, first.y)) throw bad("start needs x and y");
	const keep = [{ x: first.x, y: first.y }];
	let last = keep[0];
	let heading;
	for (const seg of segments) {
		const pts = dense(last, seg);
		pts.forEach((p, i) => {
			const end = i === pts.length - 1;
			const d = dist(last, p);
			if (d < 0.5) return;
			const h = Math.atan2(p.y - last.y, p.x - last.x);
			const turn = heading === undefined ? 0 : Math.abs(((h - heading + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);
			if (end || d >= spacing || (turn * 180) / Math.PI >= MAX_TURN_DEG) {
				keep.push({ x: p.x, y: p.y });
				heading = h;
				last = p;
			}
		});
	}
	if (keep.length < 2) throw bad("the path has no length");
	return thin(keep, MAX_POINTS);
}

/** Keep at most `max` points, always the first and last. */
function thin(points, max) {
	if (points.length <= max) return points;
	const out = [];
	for (let i = 0; i < max; i++) out.push(points[Math.round((i * (points.length - 1)) / (max - 1))]);
	return out;
}

/**
 * Points of a polyline stroke: as given (one native step per point), or
 * resampled for the pointer speed when a speed is set.
 */
export function sampleStroke(points, { speed } = {}) {
	if (!Array.isArray(points) || points.length < 2) throw bad("each stroke needs at least two points");
	for (const p of points) if (!finite(p?.x, p?.y)) throw bad("stroke points need x and y");
	if (speed === undefined) return thin(points.map(p => ({ x: p.x, y: p.y })), MAX_POINTS);
	return samplePath(points[0], points.slice(1).map(p => ({ type: "line", x: p.x, y: p.y })), { speed });
}

/** Positions of a repeated placement: explicit points, a ring or a grid. */
export function placements(spec) {
	if (Array.isArray(spec.points)) {
		for (const p of spec.points) if (!finite(p?.x, p?.y)) throw bad("points need x and y");
		return spec.points.map(p => ({ x: p.x, y: p.y }));
	}
	const ring = spec.ring;
	if (ring) {
		const { cx, cy, r, count, startDeg = -90 + 360 / (ring.count || 1) } = ring;
		if (!finite(cx, cy, r, count, startDeg) || count < 1 || count > 200) throw bad("ring needs cx, cy, r and count 1..200");
		return Array.from({ length: count }, (_, i) => {
			const a = ((startDeg + (360 * i) / count) * Math.PI) / 180;
			return { x: Math.round(cx + r * Math.cos(a)), y: Math.round(cy + r * Math.sin(a)) };
		});
	}
	const grid = spec.grid;
	if (grid) {
		const { x, y, cols, rows, dx, dy } = grid;
		if (!finite(x, y, cols, rows, dx, dy) || cols < 1 || rows < 1 || cols * rows > 200) throw bad("grid needs x, y, cols, rows, dx, dy and at most 200 cells");
		const out = [];
		for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ x: x + c * dx, y: y + r * dy });
		return out;
	}
	throw bad("place needs points, ring or grid");
}

/** Expected wall time of a native drag over these points. */
export const dragMs = points => Math.max(0, points.length - 1) * DRAG_STEP_MS;
