const CAPS = { maxWidth: 1024, maxHeight: 576 };
const CAPTURE_MS = 750;

/** A reused capture-only worker never changes the input worker's coordinate frame. */
export class InputAudit {
	constructor(open, discard) {
		this.open = open;
		this.discard = discard;
		this.content = [];
		this.captures = [];
		this.warnings = [];
		this.skipped = false;
	}

	skip() {
		this.skipped = true;
		this.cancelCapture?.();
	}

	async capture(phase, target) {
		if (this.skipped) return;
		let timer, expired = false;
		const requested = target ?? "desktop";
		const read = async () => {
			const session = await this.open();
			const targets = process.env.PAOTUI_AUDIT_WINDOW_ONLY === "1" ? [requested] : [requested, "desktop"];
			for (const candidate of new Set(targets)) {
				if (expired || this.skipped) return;
				try {
					const frame = await session.capture(candidate, CAPS);
					if (expired || this.skipped) return;
					if (frame.covered || frame.screenLocked || !frame.data?.length)
						throw new Error("capture is covered, locked or empty");
					const image = { type: "image", mimeType: "image/png", data: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString("base64") };
					this.captures.push({ phase, target: candidate, captured: true });
					this.content.push({ type: "text", text: `Input verification ${phase}: ${candidate}${candidate !== requested ? " (display fallback)" : ""}. Audit pixels do not replace the input coordinate frame.` }, image);
					return;
				} catch (error) {
					if (expired || this.skipped) return;
					this.warnings.push(`${phase} capture of ${candidate}: ${error?.message ?? error}`);
				}
			}
		};
		try {
			// A cancel ends the wait at once and discards the worker, which may be stuck
			// on a window that stopped answering: cleanup must not wait for the app.
			await Promise.race([read(), new Promise(resolve => {
				this.cancelCapture = () => {
					expired = true;
					Promise.resolve().then(() => this.discard()).catch(error => this.warnings.push(`${phase} capture cleanup: ${error?.message ?? error}`));
					resolve();
				};
			}), new Promise(resolve => {
				timer = setTimeout(() => {
					expired = true;
					this.warnings.push(`${phase} capture exceeded ${CAPTURE_MS} ms; capture and display fallback remain unconfirmed.`);
					Promise.resolve().then(() => this.discard()).catch(error => this.warnings.push(`${phase} capture cleanup: ${error?.message ?? error}`));
					resolve();
				}, CAPTURE_MS);
			})]);
		} catch (error) {
			this.warnings.push(`${phase} capture: ${error?.message ?? error}`);
		} finally { clearTimeout(timer); this.cancelCapture = undefined; }
		if (!this.skipped && !this.captures.some(capture => capture.phase === phase))
			this.captures.push({ phase, target: requested, captured: false });
	}

	attach(result) {
		result.content.push(...this.content);
		if (this.warnings.length) result.content.push({ type: "text", text: this.warnings.map(warning => `Verification warning: ${warning}`).join("\n") });
		result.structuredContent = { ...result.structuredContent, inputVerification: { blocking: false, captures: this.captures, warnings: this.warnings } };
		return result;
	}
}

export const inputActions = new Set([
	"click", "move_mouse", "drag", "scroll", "type_text", "press_keys", "hold_keys", "hold_mouse",
	"element_press", "element_set_value", "element_focus", "element_click", "element_type", "element_press_keys",
	"menu_items", "menu_select", "raise_window", "open_application", "run_sequence", "gesture",
]);
