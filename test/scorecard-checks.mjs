export function windowListing(reply, limit) {
	let windows;
	try { windows = JSON.parse(reply.text); } catch {}
	if (reply.isError || !Array.isArray(windows) || windows.length >= limit ||
		windows.some(w => !/^\d+$/.test(w?.id) || !Number.isInteger(w.pid) || w.pid <= 0 || typeof w.title !== "string" || typeof w.app !== "string") ||
		new Set(windows.map(w => w.id)).size !== windows.length) {
		throw new Error("Observer window listing failed or was incomplete");
	}
	return windows;
}

export function failureAfterObservation({ note, calls, prior }) {
	if (calls === 0 && !prior?.ok) return { invalid: true, note };
	return { ...prior, invalid: false, ok: false, postActionFailure: true, note };
}

const namesForeground = text => /Foreground is currently held by|The foreground window is not an app window/.test(text ?? "");

export function pressKeysDelivery(reply) {
	if (!reply) return "not-attempted";
	if (reply.isError) return "error";
	if (/\bpress_keys ran in takeover\b/.test(reply.text)) return "takeover";
	return /^press_keys: sent\b/.test(reply.text) ? "background" : "unconfirmed";
}

function settledPressCount(counts) {
	const samples = counts.map(titles => {
		const values = new Set(titles?.map(title => /^Press count (\d+)$/.exec(title)?.[1]).filter(value => value !== undefined));
		return values.size === 1 ? Number([...values][0]) : null;
	});
	return samples.length === 2 && samples[0] === samples[1] ? samples[0] : null;
}

export function chromiumPressOutcome({ counts, pressed, win, holder, holderStayed }) {
	const count = settledPressCount(counts);
	const expected = `BackgroundUnavailable: Window ${win.id} (Chrome_WidgetWin_1) must be in the foreground for this UI Automation action. No action was sent. ` +
		`Foreground is currently held by id ${holder.id} ${JSON.stringify(holder.title)} (${holder.app}, pid ${holder.pid}). Ask the user to bring the target window to the foreground.`;
	return {
		count,
		effect: holderStayed && count === 1,
		expectedRefusal: holderStayed && count === 0 && !!holder.app && pressed.isError && pressed.text === expected,
	};
}

export function webview2ClickOutcome({ counts, clicked, win, holder, holderStayed }) {
	const count = settledPressCount(counts);
	const expected = `InputFailed: Windows refused to activate the exact target window ${win.id}; no input was sent (Windows' foreground lock refused it 3 times in a row). ` +
		`Foreground is currently held by id ${holder.id} ${JSON.stringify(holder.title)} (${holder.app}, pid ${holder.pid}). Ask the user to bring the target window to the foreground.`;
	return {
		count,
		effect: holderStayed && count === 1,
		expectedRefusal: holderStayed && count === 0 && !!holder.app && clicked.isError && clicked.text === expected,
	};
}

export function refusalNote(note, reply) {
	if (namesForeground(note)) return note;
	if (namesForeground(reply)) return note && !note.includes(reply) ? `${note}\n${reply}` : note ?? reply;
	return (note ?? reply ?? "").slice(0, 240);
}

export function scorecardNotes(runs) {
	const notes = [...new Set(runs.filter(run => run.note).map(run => run.note))];
	return notes.filter(note => namesForeground(note)).concat(notes.filter(note => !namesForeground(note)).slice(0, 3));
}

export const seededTitle = index => `Calibration row ${index} with a unique detailed label for accessibility frame encoding and readback`;

export function classifyAxLookup(reply, node, { title, role, ref }) {
	if (reply.isError || !node) return "lookupError";
	return node.ref === ref && node.role === role && node.title === title ? "resolved" : "mismatch";
}

export function matchesObservedCell(nodes, truth) {
	return !!truth && Array.isArray(nodes) && nodes.some(node => node.role === truth.role && node.title === truth.title && node.value === truth.value);
}

export async function scorecardAxFindWithin(title, observe, search, parse) {
	const groupQuery = { title: "cc-score-panel", exact: true };
	if (!parse(await observe(groupQuery))?.[0])
		return { setup: false, note: "observer could not find the scratch panel" };
	const discovery = await search(groupQuery);
	const group = parse(discovery)?.[0];
	if (!group?.ref) return { call: discovery, effect: false, note: "server did not discover the scratch panel" };

	const query = { title, exact: true };
	const call = await search({ ...query, within: group.ref });
	const got = parse(call)?.[0];
	// The observer must not use a ref issued by the server under test.
	const truth = parse(await observe(query))?.[0];
	return { call, effect: !!got && !!truth && got.title === title && got.x === truth.x && got.y === truth.y,
		note: "found " + JSON.stringify(got?.title) + " at " + JSON.stringify(got && [got.x, got.y]) +
			"; observer " + JSON.stringify(truth && [truth.x, truth.y]) };
}

export function seededAxRows(lines) {
	const rows = new Map();
	for (const line of lines) {
		const match = /^\s*-\s+\S+ "Calibration row (\d+)\b/.exec(line);
		if (!match) continue;
		if (rows.has(match[1])) return null;
		rows.set(match[1], line.trim().replace(/\s+\[ref=e\d+\]/g, ""));
	}
	return rows;
}

export function sameAxRows(expected, got) {
	return !!expected?.size && got?.size === expected.size && [...expected].every(([id, row]) => got.get(id) === row);
}

export function earlyKeyRelease(log, holdMs, marginMs = 150) {
	const lines = log.trim().split(/\r?\n/).map(line => /^(down|up) (\d+)$/.exec(line));
	if (lines.some(line => !line) || lines[0][1] !== "down" || lines.at(-1)[1] !== "up") return false;
	const duration = Number(lines.at(-1)[2]) - Number(lines[0][2]);
	return duration >= 0 && duration < holdMs - marginMs;
}
