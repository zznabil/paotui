import { OBSERVATION_PROTOCOL, observedActions, requiresObservation, normalTarget } from "./verification.mjs";

/** Runtime tool events distinguish execution from shell text, help, and inert examples. */
export default function paotuiVerification(pi) {
	const ledgers = new Map();
	const identity = ctx => {
		const session = ctx.sessionManager.getSessionId();
		return session && ctx.agent?.id ? `${session}:${ctx.agent.id}` : undefined;
	};
	const metadata = event => pi.getAllTools().find(tool => tool.name === event.toolName);
	const refusal = reason => ({ block: true, reason: `Paotui verification: ${reason}. Inspect the intended target again with ax_find, ax_tree or screenshot.` });

	pi.on("tool_call", (event, ctx) => {
		const tool = metadata(event);
		if (tool?.mcpServerName !== "paotui") return;
		const name = tool.mcpToolName;
		if (tool.mcpReadOnlyHint === true || name === "reset_session" || name === "clipboard_write") return;
		const key = identity(ctx);
		if (!key) return refusal("the host did not provide a session and agent identity");
		const receipts = ledgers.get(key) ?? [];
		ledgers.delete(key);
		if (!observedActions.has(name)) return refusal("this desktop action has no supported verification contract");
		if (!requiresObservation(name, event.input)) return;
		if (tool.parameters?.properties?.observation?.["x-paotui-observation"] !== OBSERVATION_PROTOCOL)
			return { block: true, reason: "Paotui verification: the server does not enforce the observation protocol. Update the managed OMP installation and restart OMP." };
		const target = normalTarget(event.input.target ?? event.input.id);
		const receipt = receipts.findLast(candidate => name === "open_application"
			? candidate.applications?.includes(event.input.id)
			: event.input.ref !== undefined ? candidate.refs?.includes(event.input.ref) : candidate.target === target);
		if (!receipt) return refusal("no successful inspection in this session covers the action");
		// Never trust an observation supplied by the model; bind the host-observed receipt instead.
		return { input: { ...event.input, observation: receipt.id } };
	});

	pi.on("tool_result", (event, ctx) => {
		const tool = metadata(event);
		if (tool?.mcpServerName !== "paotui") return;
		const key = identity(ctx);
		if (!key) return;
		if (event.isError || tool.mcpToolName === "reset_session") {
			ledgers.delete(key);
			return;
		}
		const data = event.details?.structuredContent;
		const receipt = data?.paotuiObservation;
		if (data?.observationVerification?.required !== true || receipt?.protocol !== OBSERVATION_PROTOCOL || typeof receipt.id !== "string") return;
		const receipts = ledgers.get(key) ?? [];
		const current = receipts.filter(previous => previous.target !== receipt.target || previous.kind !== receipt.kind);
		current.push(receipt);
		if (current.length > 32) current.shift();
		ledgers.set(key, current);
	});

	for (const event of ["session_start", "session_switch", "session_shutdown", "session_before_compact"])
		pi.on(event, () => { ledgers.clear(); });
}
