#!/usr/bin/env node
// Demonstration client for paotui's private live stream.
// Usage: node scripts/live-client.mjs <pipe> <token> [--seconds 10]
// Get <pipe> and <token> from live_start with stream: true. The client prints one
// line per message (sequence, changed regions, age) and never stores pixels.
import net from "node:net";
import { fileURLToPath } from "node:url";
import { messageReader } from "../server/live-stream.mjs";

/** Connect, authenticate and call onMessage(header, payload) for each message. Resolves to the socket. */
export function connectLive(pipe, token, onMessage) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(pipe, () => {
			socket.write(`${token}\n`);
			resolve(socket);
		});
		socket.once("error", reject);
		socket.on("data", messageReader(onMessage));
	});
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const [pipe, token] = process.argv.slice(2);
	const seconds = Number(process.argv[process.argv.indexOf("--seconds") + 1]) || 10;
	if (!pipe || !token) {
		console.error("Usage: node scripts/live-client.mjs <pipe> <token> [--seconds 10]");
		process.exit(2);
	}
	let frames = 0, bytes = 0;
	const socket = await connectLive(pipe, token, (header, payload) => {
		if (header.type === "frame") {
			frames++;
			bytes += payload.length;
			const regions = header.regions?.map(r => `${r.width}x${r.height}@${r.x},${r.y}`).join(" ") || "full";
			console.log(`frame ${header.target} seq ${header.seq} epoch ${header.epoch} ${header.width}x${header.height} age ${Date.now() - header.at} ms changed ${regions}${header.blank ? " blank-uncertain" : ""}`);
		} else console.log(`${header.type} ${JSON.stringify(header)}`);
	});
	setTimeout(() => {
		console.log(`received ${frames} frames, ${(bytes / 1024).toFixed(0)} KiB in ${seconds} s; nothing was saved`);
		socket.destroy();
	}, seconds * 1000);
}
