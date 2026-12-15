// Cached accessibility references for repeated lookups of the same control.
//
// An entry ties a query to the ref it resolved to, the window identity at that
// time (pid, title, position, size) and the live epoch when one is watched. A hit
// is used only after the element is read again and still matches the query:
// same role, title and value rules as ax_find, and the same bounds. Anything else
// is a miss, and the caller searches again: first around the old position
// (scoped reacquisition), then the whole window. A query that matched more than
// one element is never cached, so a hit cannot hide an ambiguity the full search
// reported.

const MAX_ENTRIES = 256;

export const queryKey = (target, q) => JSON.stringify([String(target), q.role ?? null, q.title ?? null, q.value ?? null, !!q.exact, q.within ?? null]);

const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b).trim().toLowerCase();
const has = (field, text) => text === undefined || String(field ?? "").toLowerCase().includes(String(text).toLowerCase());
const compactRole = role => String(role ?? "").toLowerCase().replace(/[ _-]/g, "");
const queryRole = role => (role === "radiobutton" ? "radio" : role);

export const isExactMatch = (node, q) => !!node
	&& (q.title === undefined || same(node.title, q.title))
	&& (q.value === undefined || same(node.value, q.value));

/** True when node satisfies the query with ax_find's rules (whole role; title/value substring, or whole with exact). */
export function nodeMatches(node, q) {
	if (!node) return false;
	if (q.role) {
		const wanted = queryRole(compactRole(q.role));
		const printed = queryRole(compactRole(node.role));
		const native = queryRole(compactRole(node.nativeRole));
		if (printed !== wanted && !(native === wanted && !(wanted === "tab" && printed === "tabgroup"))) return false;
	}
	if (q.exact) return isExactMatch(node, q);
	return has(node.title, q.title) && has(node.value, q.value);
}

export const sameBounds = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
export const sameWindow = (a, b) => !!a && !!b && a.pid === b.pid && a.title === b.title && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
export const inWindowBounds = (win, node) => !!win && !!node
	&& node.width > 0 && node.height > 0 && win.width > 0 && win.height > 0
	&& node.x + node.width > win.x && node.x < win.x + win.width
	&& node.y + node.height > win.y && node.y < win.y + win.height;

export class AxCache {
	constructor(max = MAX_ENTRIES) {
		this.max = max;
		this.entries = new Map();
		this.stats = { hits: 0, misses: 0, stale: 0, reacquired: 0, full: 0, invalidated: 0 };
	}

	get(target, q) {
		const key = queryKey(target, q);
		const entry = this.entries.get(key);
		if (!entry) return undefined;
		// Refresh recency.
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry;
	}

	set(target, q, node, window, epoch, meta = {}) {
		const key = queryKey(target, q);
		this.entries.delete(key);
		this.entries.set(key, {
			target: String(target), q, ref: node.ref, node, window, epoch, at: Date.now(),
			unique: meta.unique ?? true,
			wasExact: meta.wasExact ?? (!!q.exact || isExactMatch(node, q)),
		});
		while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
	}

	drop(target, q) {
		this.entries.delete(queryKey(target, q));
	}

	invalidate(target) {
		for (const [key, entry] of this.entries)
			if (target === undefined || entry.target === String(target)) {
				this.entries.delete(key);
				this.stats.invalidated++;
			}
	}

	clear() {
		this.invalidate();
	}
}
