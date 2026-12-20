import { expect, test } from "bun:test";
import { waitForLatest } from "./registry";

const cli = { name: "@ricardolurain/pi-coding-agent", version: "1.0.0-zen.2" };
const leaf = { name: "@ricardolurain/pi-natives-linux-x64", version: cli.version };

test("waits past a published version with a stale latest tag and a temporarily unreachable index", async () => {
	let polls = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
			if (name === cli.name && ++polls === 1) return new Response(null, { status: 503 });
			const latest = name === cli.name && polls < 3 ? "1.0.0-zen.1" : cli.version;
			return Response.json({ "dist-tags": { latest }, versions: { [cli.version]: {} } });
		},
	});
	try {
		await waitForLatest([cli, leaf], { registry: server.url.origin, pollMs: 1, timeoutMs: 2000 });
		expect(polls).toBe(3);
	} finally {
		server.stop(true);
	}
});

test("names the blocking package if latest points to a version missing from the installer index", async () => {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => Response.json({ "dist-tags": { latest: leaf.version }, versions: {} }),
	});
	try {
		await expect(waitForLatest([leaf], { registry: server.url.origin, timeoutMs: 0 })).rejects.toThrow(
			`${leaf.name}@${leaf.version}`,
		);
	} finally {
		server.stop(true);
	}
});
