#!/usr/bin/env bun
/**
 * Upstream tag following for zen/main.
 *
 *   bun scripts/zen/follow.ts select [--ref zen/main] [--upstream <url>]
 *
 * Prints `base=<tag>` and, when a newer upstream tag exists, `next=<tag>` (one
 * tag per run, in semver order). Only plain `vX.Y.Z` tags count.
 */
import { $ } from "bun";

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

/** The first plain tag strictly newer than `base`, or undefined. */
export function nextTag(upstream: readonly string[], base: string): string | undefined {
	return plainTags(upstream).find(tag => compareTags(tag, base) > 0);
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
	if (command !== "select") throw new Error("usage: follow.ts select [--ref <branch>] [--upstream <url>]");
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
	const next = nextTag(upstream, base);
	console.log(`base=${base}`);
	if (next) console.log(`next=${next}`);
}
