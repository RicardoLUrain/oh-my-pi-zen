import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { nextTag, plainTags } from "./follow";

let stop: (() => void) | undefined;
afterEach(() => {
	stop?.();
	stop = undefined;
});

function registry(versions: string[], firstWindowsStatus = 200) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			const { origin, pathname } = new URL(req.url);
			const windows = pathname.includes("win32-arm64");
			if (req.method === "HEAD") {
				const first = pathname.endsWith(`/${versions[0]}.tgz`);
				return new Response(null, { status: windows && first ? firstWindowsStatus : 200 });
			}
			const published = windows && firstWindowsStatus === 0 ? versions.slice(1) : versions;
			return Response.json({
				"dist-tags": { latest: versions.at(-1) },
				versions: Object.fromEntries(
					published.map(version => [version, { dist: { tarball: `${origin}${pathname}/${version}.tgz` } }]),
				),
			});
		},
	});
	stop = () => server.stop(true);
	return server.url.origin;
}

describe("zen follow tag selection", () => {
	it("keeps only plain vX.Y.Z tags in semver order", () => {
		expect(
			plainTags([
				"v18.10.0",
				"v18.9.2",
				"v18.13.3-rc.1",
				"zen/v17.3.0-zen.1",
				"v18.13.3-zen.1",
				"canary",
				"v18.9.10",
			]),
		).toEqual(["v18.9.2", "v18.9.10", "v18.10.0"]);
	});

	it("bases on the version the branch records after upstream moves that version's tag past it", async () => {
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "zen-follow-"));
		const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		const run = (...cmd: string[]) => {
			const result = Bun.spawnSync(cmd, { cwd: repo, env });
			if (result.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${result.stderr.toString()}`);
			return result.stdout.toString();
		};
		const git = (...args: string[]) =>
			run("git", "-c", "user.name=zen", "-c", "user.email=zen@example.invalid", ...args);
		const commit = async (version: string, message: string) => {
			await Bun.write(path.join(repo, "packages/natives/package.json"), JSON.stringify({ version, message }));
			git("add", "-A");
			git("commit", "-qm", message);
		};
		try {
			git("init", "-q");
			await commit("1.0.0", "bump 1.0.0");
			git("tag", "v1.0.0");
			await commit("1.0.1", "bump 1.0.1");
			git("branch", "zen");
			// Upstream re-cuts 1.0.1 one commit later, so its tag no longer points into the zen branch.
			await commit("1.0.1", "rebump 1.0.1");
			git("tag", "v1.0.1");
			await commit("1.0.2", "bump 1.0.2");
			git("tag", "v1.0.2");
			const follow = path.join(import.meta.dir, "follow.ts");
			const npm = registry(["1.0.2"]);
			const selected = await $`${process.execPath} ${follow} select --ref zen --upstream ${repo} --registry ${npm}`
				.cwd(repo)
				.env(env)
				.quiet()
				.text();
			expect(selected).toBe("base=v1.0.1\nnext=v1.0.2\n");
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	const upstream = ["v18.14.0", "v18.13.3-rc.1", "v18.13.4", "v18.13.3", "v18.13.2"];
	const versions = ["18.13.3", "18.13.4", "18.14.0"];
	it("follows one complete stable release at a time, in semver order", async () => {
		const npm = registry(versions);
		expect(await nextTag(upstream, "v18.13.2", npm)).toBe("v18.13.3");
		expect(await nextTag(upstream, "v18.14.0", npm)).toBeUndefined();
	});
	it("skips a release missing a platform but waits if no later stable release is ready", async () => {
		const npm = registry(versions, 0);
		expect(await nextTag(upstream, "v18.13.2", npm)).toBe("v18.13.4");
		expect(await nextTag(["v18.13.3", "v18.13.4-rc.1"], "v18.13.2", npm)).toBeUndefined();
	});
	it("skips a missing tarball even if the index lists its version", async () => {
		expect(await nextTag(upstream, "v18.13.2", registry(versions, 404))).toBe("v18.13.4");
	});
	it("does not jump past a release on a transient registry error", async () => {
		expect(await nextTag(upstream, "v18.13.2", registry(versions, 503))).toBeUndefined();
	});
});
