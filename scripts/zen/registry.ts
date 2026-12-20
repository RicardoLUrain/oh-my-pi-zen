import type { PackageSpec } from "../ci-release-publish";

export const npmRegistry = "https://registry.npmjs.org";

interface InstallIndex {
	"dist-tags": { latest?: string };
	versions: Record<string, { dist?: { tarball?: string } }>;
}

/** Use the installer's index. A failed lookup is not evidence that a release was skipped. */
export async function installIndex(name: string, registry: string): Promise<InstallIndex> {
	const response = await fetch(`${registry}/${name.replace("/", "%2F")}`, {
		headers: { accept: "application/vnd.npm.install-v1+json" },
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`npm index ${name}: HTTP ${response.status}`);
	const index = (await response.json()) as InstallIndex;
	if (!index.versions || !index["dist-tags"]) throw new Error(`Invalid npm index for ${name}`);
	return index;
}

/** A published version and its `latest` alias can appear at different times. */
export async function waitForLatest(
	packages: readonly PackageSpec[],
	{ registry = npmRegistry, timeoutMs = 60 * 60_000, pollMs = 30_000 } = {},
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let pending = packages;
	while (pending.length) {
		const indexes = await Promise.allSettled(pending.map(pkg => installIndex(pkg.name, registry)));
		pending = pending.filter(({ version }, i) => {
			const result = indexes[i];
			return (
				result.status === "rejected" ||
				result.value["dist-tags"].latest !== version ||
				!result.value.versions[version]
			);
		});
		if (!pending.length) return;
		const names = pending.map(pkg => `${pkg.name}@${pkg.version}`).join(", ");
		if (Date.now() >= deadline) throw new Error(`npm latest not ready for ${names}`);
		console.log(`Waiting for npm latest: ${names}`);
		await Bun.sleep(pollMs);
	}
}
