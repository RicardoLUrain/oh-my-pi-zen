import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { nextTag, plainTags } from "./follow";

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
			expect(run(process.execPath, follow, "select", "--ref", "zen", "--upstream", repo)).toBe(
				"base=v1.0.1\nnext=v1.0.2\n",
			);
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	it("follows one tag at a time, never skipping and never offering prereleases", () => {
		const upstream = ["v18.13.3", "v18.14.0", "v18.13.4-canary.1", "v18.13.4", "v18.13.2"];
		expect(nextTag(upstream, "v18.13.2")).toBe("v18.13.3");
		expect(nextTag(upstream, "v18.13.3")).toBe("v18.13.4");
		expect(nextTag(upstream, "v18.13.4")).toBe("v18.14.0");
		expect(nextTag(upstream, "v18.14.0")).toBeUndefined();
	});
});
