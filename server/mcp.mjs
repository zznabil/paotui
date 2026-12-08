// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0).
// Zero dependencies, so the server answers `initialize` at once, before the
// native addon is installed or loaded.

import { createInterface } from "node:readline";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/**
 * Windows UI Automation failures can carry the OS text of error code 0,
 * "The operation completed successfully.", which reads as success inside an
 * error. Say what it means instead. Only a UI Automation failure means the
 * control refused the action; others (window enumeration, capture) say only
 * that no code came. While the session is locked, say so and how to recover.
 */
export function tidyNativeError(message) {
	const integrityFailure = /^(PermissionDenied: (window|button) \d+ cannot receive synthetic input: cannot (?:read process \d+'s integrity token|inspect process \d+'s integrity level)(?: \([^\r\n]*?\))?); (?:the target may run elevated,[^\r\n]*?, so )?(no input was sent|the failed step sent nothing)(?=$|[. (\r\n])/.exec(message);
	if (integrityFailure) {
		const [, diagnostic, target, delivery] = integrityFailure;
		// Remove the addon's escalation advice without losing notes from the call.
		const notes = message.slice(integrityFailure[0].length)
			.replace(/^\. Run omp at the target's integrity level and user, or use an accessibility action the app exposes instead\.?(?=$|[ (\r\n])/, "");
		const cause = "The Windows addon could not verify the target's integrity. This can happen with AppContainer or other restricted processes.";
		const guidance = target === "button"
			? "Read the current state with ax_find or ax_tree to see whether the action took effect. If the action is still needed or the state cannot be verified, ask the user to perform it manually."
			: "Before any retry, read the current state with ax_find or ax_tree. If the action is still needed and the control is exposed, use element_focus (which can bring the window to the front), then try element_press once and verify the result with AX. If that attempt is refused or the AX route is unavailable, ask the user to perform the action manually. Takeover uses the same integrity check.";
		return `${diagnostic}; ${delivery}${notes}\n${cause} ${guidance}`;
	}

	const why = /UI Automation|^Ax[A-Z]/.test(message)
		? ": the native layer gave no error code; the control refused the action or is not reachable through UI Automation"
		: ": the native layer gave no error code";
	const coded = message.replace(/(?:: )?The operation completed successfully\.?/g, why);
	// The addon names its own JS API; agents call the MCP tool.
	const tidy = coded
		.replace(/\buse apps\.list\(\)/g, "use list_applications (query filters by name)")
		.replace(/\bre-run ax\(\)\/find\(\)/g, "read the element again with ax_tree or ax_find");
	return coded !== message && /\(the screen is locked\)/.test(message)
		? `${tidy}. The Windows session is locked or on a secure desktop; unlock or reconnect it, then retry.`
		: tidy;
}

/**
 * @param {{ name: string, version: string, instructions: string,
 *   tools: Array<{ name: string, description: string, inputSchema: object, annotations?: object }>,
 *   call: (name: string, args: object, ctx: { requestId: unknown }) => Promise<{ content: object[], isError?: boolean }>,
 *   cancel: (requestId: unknown) => void, log: (msg: string) => void,
 *   shutdown: (reason: string) => void }} server
 */
export function serveStdio(server) {
	const send = msg => process.stdout.write(`${JSON.stringify(msg)}\n`);
	const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
	const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

	async function handle(msg) {
		const { id, method, params } = msg;
		const isRequest = id !== undefined && id !== null;
		switch (method) {
			case "initialize": {
				const asked = params?.protocolVersion;
				return reply(id, {
					protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: server.name, version: server.version },
					instructions: server.instructions,
				});
			}
			case "ping":
				return isRequest && reply(id, {});
			case "tools/list":
				return reply(id, { tools: server.tools });
			case "tools/call": {
				const name = params?.name;
				if (!server.tools.some(t => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
				try {
					return reply(id, await server.call(name, params?.arguments ?? {}, { requestId: id }));
				} catch (error) {
					const text = tidyNativeError(error instanceof Error ? error.message : String(error));
					const res = { content: [{ type: "text", text }, ...(error?.content ?? [])], isError: true };
					if (error?.structured) res.structuredContent = error.structured;
					return reply(id, res);
				}
			}
			case "notifications/cancelled":
				return server.cancel(params?.requestId);
			default:
				if (method?.startsWith("notifications/")) return;
				if (isRequest) return fail(id, -32601, `Method not found: ${method}`);
		}
	}

	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", line => {
		if (!line.trim()) return;
		let msg;
		try {
			msg = JSON.parse(line);
		} catch {
			return fail(null, -32700, "Parse error");
		}
		handle(msg).catch(error => server.log(`handler error: ${error?.stack ?? error}`));
	});
	rl.on("close", () => server.shutdown("stdin closed"));
}
