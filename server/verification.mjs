import { createHash, randomUUID } from "node:crypto";

export const OBSERVATION_PROTOCOL = 1;
export const observationRequired = process.argv.includes("--require-observation");
export const observedActions = new Set([
	"click", "move_mouse", "drag", "scroll", "type_text", "press_keys", "hold_keys", "hold_mouse",
	"element_press", "element_set_value", "element_focus", "element_click", "element_type", "element_press_keys",
	"menu_items", "menu_select", "raise_window", "open_application",
]);
export const pointerActions = new Set(["click", "move_mouse", "drag", "scroll", "hold_mouse"]);
const nativeActions = new Set([
	"click", "moveMouse", "drag", "scroll", "typeText", "keyChord", "holdKeys", "holdMouse",
	"axPerform", "axSetValue", "axFocus", "axClick", "axType", "axKeyChord", "menuItems", "menuSelect", "raiseWindow", "openApplication",
]);
const underlying = new WeakMap();
export const sessionIdentity = session => underlying.get(session) ?? session;
export const requiresObservation = (name, args) => observedActions.has(name) && (name !== "open_application" || args.activate === true);
export const observationFailure = reason => new Error(`ObservationRequired: ${reason}; no input was sent. Inspect the intended target again with ax_find, ax_tree or screenshot before retrying.`);
export const observationDigest = value => createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value) ?? "null").digest("hex");
export const normalTarget = value => typeof value === "string" ? value.replace(/^\s*window:\s*(\S+)\s*$/i, "$1") : value;

/** Each call owns its guard, including native work that outlives a cancelled request. */
export function guardSession(session, beforeInput) {
	const methods = new Map();
	const proxy = new Proxy(session, {
		get(object, key) {
			const value = Reflect.get(object, key, object);
			if (typeof value !== "function") return value;
			if (!methods.has(key)) methods.set(key, nativeActions.has(key)
				? async (...args) => { await beforeInput(); return value.apply(object, args); }
				: value.bind(object));
			return methods.get(key);
		},
	});
	underlying.set(proxy, session);
	return proxy;
}

/** Observations live only in this server process and native generation, never in agent prose. */
export class Observations {
	#entries = new Map();
	#generation = randomUUID();

	clear() {
		this.#entries.clear();
		this.#generation = randomUUID();
	}

	remember({ target, refs = [], applications, kind, frame, verify }) {
		const id = randomUUID();
		const descriptor = { protocol: OBSERVATION_PROTOCOL, id, target, refs, kind, frame, applications };
		this.#entries.set(id, { descriptor, verify, generation: this.#generation, recordedAt: performance.now() });
		while (this.#entries.size > 32) this.#entries.delete(this.#entries.keys().next().value);
		return descriptor;
	}

	/** Consume every outstanding observation before an attempt, even when that attempt fails. */
	prepare(name, args) {
		const record = this.#entries.get(args.observation);
		this.#entries.clear();
		if (!record || record.generation !== this.#generation) throw observationFailure("no observation from this native session matches the action");
		const { descriptor } = record;
		if (name === "open_application") {
			if (!descriptor.applications?.includes(args.id)) throw observationFailure("the requested application was not inspected");
		} else if (args.ref !== undefined) {
			if (!descriptor.refs.includes(args.ref)) throw observationFailure("the requested element was not inspected");
		} else if (normalTarget(args.target ?? args.id) !== descriptor.target) {
			throw observationFailure("the requested window differs from the inspected target");
		}
		return async context => {
			if (record.generation !== this.#generation || performance.now() - record.recordedAt > 30_000)
				throw observationFailure("the observation expired or the native session changed");
			await record.verify(name, args, context);
			if (record.generation !== this.#generation || performance.now() - record.recordedAt > 30_000)
				throw observationFailure("the observation expired or the native session changed during verification");
		};
	}
}
