// Private, opt-in live frame stream beside MCP.
//
// A Windows named pipe with a random name, never a network listener. The first
// line a client sends must be the session token returned by live_start; any
// other client is dropped before it receives anything. Each client holds at most
// one pending message: a newer frame replaces an unsent one (counted as
// superseded). Nothing is written to disk. Closing the stream ends every client.
//
// Wire format, repeated: u32le header length, UTF-8 JSON header, u32le payload
// length, payload (a PNG for "frame" messages, empty otherwise).

import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";

export const STREAM_LIMITS = Object.freeze({ maxClients: 2, authMs: 2000, maxHeader: 64 * 1024, maxPayload: 16 * 1024 * 1024 });

export function encodeMessage(header, payload = Buffer.alloc(0)) {
	const head = Buffer.from(JSON.stringify(header), "utf8");
	const out = Buffer.alloc(8 + head.length + payload.length);
	out.writeUInt32LE(head.length, 0);
	head.copy(out, 4);
	out.writeUInt32LE(payload.length, 4 + head.length);
	payload.copy(out, 8 + head.length);
	return out;
}

/** Incremental decoder for encodeMessage output. */
export function messageReader(onMessage) {
	let buf = Buffer.alloc(0);
	return chunk => {
		buf = Buffer.concat([buf, chunk]);
		for (;;) {
			if (buf.length < 4) return;
			const h = buf.readUInt32LE(0);
			if (h > STREAM_LIMITS.maxHeader) throw new Error("stream header too large");
			if (buf.length < 8 + h) return;
			const p = buf.readUInt32LE(4 + h);
			if (p > STREAM_LIMITS.maxPayload) throw new Error("stream payload too large");
			if (buf.length < 8 + h + p) return;
			const header = JSON.parse(buf.toString("utf8", 4, 4 + h));
			const payload = buf.subarray(8 + h, 8 + h + p);
			buf = buf.subarray(8 + h + p);
			onMessage(header, payload);
		}
	};
}

export class LiveStream {
	constructor() {
		this.token = randomBytes(32).toString("hex");
		this.pipe = `\\\\.\\pipe\\paotui-live-${process.pid}-${randomBytes(12).toString("hex")}`;
		this.clients = new Set();
		this.pending = new Set();
		this.stats = { sent: 0, superseded: 0, rejected: 0 };
		this.server = net.createServer(socket => this.accept(socket));
		this.server.maxConnections = STREAM_LIMITS.maxClients + 1;
	}

	listen() {
		return new Promise((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(this.pipe, () => {
				this.server.off("error", reject);
				resolve(this);
			});
		});
	}

	accept(socket) {
		const client = { socket, authed: false, pending: undefined, busy: false, timer: undefined };
		let line = "";
		this.pending.add(client);
		client.timer = setTimeout(() => this.reject(client, "no token"), STREAM_LIMITS.authMs);
		socket.on("error", () => this.drop(client));
		socket.on("close", () => this.drop(client));
		socket.on("data", chunk => {
			if (client.authed) return; // clients only read after the handshake
			if (line.length + chunk.length > 256) return this.reject(client, "token too long");
			line += chunk.toString("utf8");
			if (line.length > 256) return this.reject(client, "token too long");
			const nl = line.indexOf("\n");
			if (nl < 0) return;
			clearTimeout(client.timer);
			client.timer = undefined;
			const given = Buffer.from(line.slice(0, nl).trim());
			const want = Buffer.from(this.token);
			if (given.length !== want.length || !timingSafeEqual(given, want)) return this.reject(client, "bad token");
			if ([...this.clients].filter(c => c.authed).length >= STREAM_LIMITS.maxClients) return this.reject(client, "too many clients");
			this.pending.delete(client);
			client.authed = true;
			this.clients.add(client);
			this.write(client, encodeMessage({ type: "hello", at: Date.now() }));
		});
	}

	reject(client, why) {
		clearTimeout(client.timer);
		client.timer = undefined;
		this.pending.delete(client);
		this.stats.rejected++;
		try { client.socket.destroy(new Error(why)); } catch {}
	}

	drop(client) {
		clearTimeout(client.timer);
		client.timer = undefined;
		this.pending.delete(client);
		this.clients.delete(client);
		client.pending = undefined;
	}

	write(client, message) {
		if (client.busy) {
			if (client.pending) this.stats.superseded++;
			client.pending = message; // newest wins
			return;
		}
		client.busy = true;
		this.stats.sent++;
		client.socket.write(message, () => {
			client.busy = false;
			const next = client.pending;
			client.pending = undefined;
			if (next && this.clients.has(client)) this.write(client, next);
		});
	}

	publish(header, payload) {
		if (!this.clients.size) return;
		const message = encodeMessage(header, payload);
		for (const client of this.clients) if (client.authed) this.write(client, message);
	}

	close() {
		for (const c of [...this.pending, ...this.clients]) {
			clearTimeout(c.timer);
			c.timer = undefined;
			c.pending = undefined;
			try { c.socket.destroy(); } catch {}
		}
		this.pending.clear();
		this.clients.clear();
		return new Promise(resolve => this.server.close(() => resolve()));
	}

	info() {
		return { pipe: this.pipe, token: this.token, clients: [...this.clients].filter(c => c.authed).length, ...this.stats };
	}
}
