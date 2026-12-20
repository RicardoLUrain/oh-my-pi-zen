#!/usr/bin/env bun
/**
 * Upstream tag following for zen/main.
 *
 *   bun scripts/zen/follow.ts select [--ref zen/main] [--upstream <url>] [--registry <url>]
 *
 * Prints `base=<tag>` and the earliest newer stable `next=<tag>` with all six
 * official native packages installable. Only plain `vX.Y.Z` tags count.
 */
import { $ } from "bun";
import { installIndex, npmRegistry } from "./registry";
import { nativeTags } from "./release";

const PLAIN_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;

function key(tag: string): [number, number, number] {
	const match = PLAIN_TAG.exec(tag);
	if (!match) throw new Error(`Not a plain release tag: ${tag}`);
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareTags(a: string, b: string): number {
	const ka = key(a);
	const kb = key(b);
	return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
}

export function plainTags(tags: readonly string[]): string[] {
	return tags.filter(tag => PLAIN_TAG.test(tag)).sort(compareTags);
}

/** Only skip an earlier tag for an actual gap, never for an inconclusive lookup. */
export async function nextTag(
	upstream: readonly string[],
	base: string,
	registry = npmRegistry,
): Promise<string | undefined> {
	const candidates = plainTags(upstream).filter(tag => compareTags(tag, base) > 0);
	if (!candidates.length) return undefined;
	try {
		const indexes = await Promise.all(nativeTags.map(tag => installIndex(`@oh-my-pi/pi-natives-${tag}`, registry)));
		for (const tag of candidates) {
			const version = tag.slice(1);
			const tarballs = indexes.map(index => index.versions[version]?.dist?.tarball);
			if (tarballs.every((url): url is string => !!url)) {
				const available = await Promise.all(
					tarballs.map(async url => {
						const response = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(15_000) });
						if (response.status === 404) return false;
						if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
						return true;
					}),
				);
				if (available.every(Boolean)) return tag;
			}
			console.error(`${tag} lacks one or more installable upstream native packages`);
		}
	} catch (error) {
		console.error(`::warning::Could not confirm upstream npm availability; deferring this run: ${error}`);
	}
	return undefined;
}

async function lines(cmd: Promise<{ text(): string }>): Promise<string[]> {
	return (await cmd)
		.text()
		.split("\n")
		.map(l => l.trim())
		.filter(Boolean);
}

if (import.meta.main) {
	const [command, ...rest] = process.argv.slice(2);
	if (command !== "select")
		throw new Error("usage: follow.ts select [--ref <branch>] [--upstream <url>] [--registry <url>]");
	const arg = (name: string, fallback: string) => {
		const i = rest.indexOf(name);
		return i === -1 ? fallback : (rest[i + 1] ?? fallback);
	};
	const ref = arg("--ref", "zen/main");
	const upstreamUrl = arg("--upstream", "https://github.com/can1357/oh-my-pi.git");
	// zen never edits packages/natives/package.json, so its version names the upstream release the branch is built on.
	// Tag ancestry cannot tell: upstream sometimes moves a release tag to a later commit after cutting it.
	const natives = `${ref}:packages/natives/package.json`;
	const { version } = (await $`git show ${natives}`.quiet().json()) as { version: string };
	const base = `v${version}`;
	const remote = await lines($`git ls-remote --tags --refs ${upstreamUrl} ${"refs/tags/v*"}`.quiet());
	const upstream = remote.map(line => line.split("\t")[1]?.replace("refs/tags/", "") ?? "");
	const next = await nextTag(upstream, base, arg("--registry", npmRegistry));
	console.log(`base=${base}`);
	if (next) console.log(`next=${next}`);
}
