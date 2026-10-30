import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { packedFilename, publishOrder, rewriteZenText, transformManifest, zenVersion, type Manifest } from "./release";

describe("publish-time identity boundary", () => {
	test("rewrites import subpaths and native template lookups without rewriting the zen scope twice", () => {
		const input = `import x from "@oh-my-pi/pi-ai/models"; const leaf = \`@oh-my-pi/pi-natives-\${tag}\`; const update = "@oh-my-pi-zen/pi-coding-agent";`;
		const output = rewriteZenText(input);
		expect(output).toBe(
			`import x from "@oh-my-pi-zen/pi-ai/models"; const leaf = \`@oh-my-pi-zen/pi-natives-\${tag}\`; const update = "@oh-my-pi-zen/pi-coding-agent";`,
		);
		expect(rewriteZenText(output)).toBe(output);
	});

	test("executes the renamed compatibility loader against the zen host registry, not plugin-local SDKs", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "zen-loader-identity-"));
		const repoRoot = path.resolve(import.meta.dir, "../..");
		try {
			const hostRoot = path.join(root, "host");
			const stagedSourceRoot = path.join(hostRoot, "packages/coding-agent/src");
			const loaderRelative = "extensibility/plugins/legacy-pi-compat.ts";
			const loader = path.join(stagedSourceRoot, loaderRelative);
			for (const relative of [loaderRelative, "extensibility/module-path.ts"]) {
				await Bun.write(
					path.join(stagedSourceRoot, relative),
					rewriteZenText(await Bun.file(path.join(repoRoot, "packages/coding-agent/src", relative)).text()),
				);
			}
			// Link the real workspace dependencies so a mock cannot hide a split host runtime.
			const links = [
				[path.join(repoRoot, "packages/coding-agent/src/discovery"), path.join(stagedSourceRoot, "discovery")],
				[path.join(repoRoot, "packages/utils"), path.join(hostRoot, "node_modules/@oh-my-pi-zen/pi-utils")],
				[path.join(repoRoot, "packages/ai"), path.join(hostRoot, "node_modules/@oh-my-pi-zen/pi-ai")],
				[path.join(repoRoot, "node_modules/@babel/parser"), path.join(hostRoot, "node_modules/@babel/parser")],
			];
			for (const [target, link] of links) {
				await fs.mkdir(path.dirname(link!), { recursive: true });
				await fs.symlink(target!, link!, process.platform === "win32" ? "junction" : "dir");
			}
			const scopes = ["@oh-my-pi-zen", "@oh-my-pi", "@mariozechner", "@earendil-works"];
			const entries: string[] = [];
			for (const [index, scope] of scopes.entries()) {
				const plugin = path.join(root, `plugin-${index}`);
				const localSdk = path.join(plugin, "node_modules", scope, "pi-ai");
				await Bun.write(
					path.join(localSdk, "package.json"),
					JSON.stringify({
						name: `${scope}/pi-ai`,
						type: "module",
						exports: { "./api-registry": "./registry.js" },
					}),
				);
				await Bun.write(path.join(localSdk, "registry.js"), 'throw new Error("plugin-local SDK loaded");');
				const entry = path.join(plugin, "index.ts");
				await Bun.write(entry, `export { getCustomApi, registerCustomApi } from "${scope}/pi-ai/api-registry";`);
				entries.push(entry);
			}
			const probe = path.join(root, "probe.ts");
			await Bun.write(
				probe,
				[
					'import assert from "node:assert/strict";',
					// The staged loader path is runtime-selected; this probe exercises its module boundary.
					`const host = await import(${JSON.stringify(path.join(repoRoot, "packages/ai/src/api-registry.ts"))});`,
					`const { loadLegacyPiModule } = await import(${JSON.stringify(loader)});`,
					"const realResolve = Bun.resolveSync.bind(Bun);",
					"Bun.resolveSync = (specifier, from) => {",
					'  if (specifier.startsWith("@oh-my-pi/")) throw new Error("unrewritten canonical host scope");',
					"  return realResolve(specifier, from);",
					"};",
					'const stream = () => { throw new Error("stream must not execute"); };',
					'host.registerCustomApi("zen-host-read", stream, "zen-stage-probe");',
					`for (const [index, entry] of ${JSON.stringify(entries)}.entries()) {`,
					"  const loaded = await loadLegacyPiModule(entry);",
					'  assert.equal(loaded.getCustomApi("zen-host-read")?.streamSimple, stream);',
					'  loaded.registerCustomApi("zen-plugin-write-" + index, stream, "zen-stage-probe");',
					'  assert.equal(host.getCustomApi("zen-plugin-write-" + index)?.streamSimple, stream);',
					"}",
					'console.log("zen staged host registry shared");',
				].join("\n"),
			);
			const child = Bun.spawn([process.execPath, probe], {
				cwd: root,
				env: { ...process.env, PI_BUNDLED: "", XDG_CACHE_HOME: path.join(root, "cache") },
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect(exitCode, stderr).toBe(0);
			expect(stdout.trim()).toBe("zen staged host registry shared");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("pins all internal dependency protocols and strips unsupported native platforms", () => {
		const manifest: Manifest = {
			name: "@oh-my-pi/pi-natives",
			version: "18.13.3",
			omp: { rename: "@oh-my-pi/pi-coding-agent" },
			repository: { type: "git", url: "git+https://github.com/can1357/oh-my-pi.git", directory: "packages/natives" },
			dependencies: { "@oh-my-pi/pi-utils": "catalog:", react: "catalog:" },
			devDependencies: { "@oh-my-pi/pi-ai": "workspace:*" },
			peerDependencies: { "@oh-my-pi-zen/pi-wire": ">=18.0.0" },
			optionalDependencies: {
				"@oh-my-pi/pi-natives-linux-x64": "^18.13.3",
				"@oh-my-pi/pi-natives-darwin-arm64": "18.13.3",
				"@oh-my-pi/pi-natives-linux-arm64": "18.13.3",
				"@oh-my-pi/pi-natives-darwin-x64": "18.13.3",
				"@oh-my-pi/pi-natives-win32-x64": "18.13.3",
				"@oh-my-pi/pi-natives-win32-arm64": "18.13.3",
			},
		};
		const result = transformManifest(manifest, "18.13.3-zen.1", { react: "19.2.7" });
		expect(result.name).toBe("@oh-my-pi-zen/pi-natives");
		expect(result.version).toBe("18.13.3-zen.1");
		expect(result.omp?.rename).toBeUndefined();
		expect(result.repository).toEqual({
			type: "git",
			url: "git+https://github.com/cagedbird043/oh-my-pi-zen.git",
			directory: "packages/natives",
		});
		expect(result.dependencies).toEqual({ "@oh-my-pi-zen/pi-utils": "18.13.3-zen.1", react: "19.2.7" });
		expect(result.devDependencies).toEqual({ "@oh-my-pi-zen/pi-ai": "18.13.3-zen.1" });
		expect(result.peerDependencies).toEqual({ "@oh-my-pi-zen/pi-wire": "18.13.3-zen.1" });
		expect(result.optionalDependencies).toEqual({
			"@oh-my-pi-zen/pi-natives-linux-x64": "18.13.3-zen.1",
			"@oh-my-pi-zen/pi-natives-darwin-arm64": "18.13.3-zen.1",
			"@oh-my-pi-zen/pi-natives-linux-arm64": "18.13.3-zen.1",
		});
		expect(() =>
			transformManifest(
				{ name: "@oh-my-pi/pi-ai", version: "18.13.3", dependencies: { "@oh-my-pi/new-package": "workspace:*" } },
				"18.13.3-zen.1",
				{},
			),
		).toThrow("Unapproved internal dependency");
	});
});

test("selects first, incremented and explicit zen release numbers", () => {
	expect(zenVersion("18.13.3", "")).toBe("18.13.3-zen.1");
	expect(zenVersion("18.13.3", "", "18.13.3-zen.4")).toBe("18.13.3-zen.5");
	expect(zenVersion("18.13.3", "", "18.12.0-zen.8")).toBe("18.13.3-zen.1");
	expect(zenVersion("18.13.3", "2", "18.13.3-zen.4")).toBe("18.13.3-zen.2");
	expect(() => zenVersion("18.13.3", "0")).toThrow("Invalid zen release number");
});

test("publishes native leaves before dependents and coding-agent last", () => {
	const leaf: Manifest = { name: "leaf", version: "1" };
	const core: Manifest = { name: "core", version: "1", optionalDependencies: { leaf: "1" } };
	const cli: Manifest = { name: "@oh-my-pi-zen/pi-coding-agent", version: "1", dependencies: { core: "1" } };
	const independent: Manifest = { name: "independent", version: "1" };
	const manifests = new Map([cli, core, leaf, independent].map(manifest => [manifest.name, manifest]));
	const ordered = publishOrder(
		[...manifests.values()].map(manifest => ({ name: manifest.name, version: "1", dir: manifest.name })),
		manifests,
	);
	expect(ordered.map(pkg => pkg.name)).toEqual(["leaf", "core", "independent", "@oh-my-pi-zen/pi-coding-agent"]);
});

test("reads npm 11 and npm 12 pack output", () => {
	expect(packedFilename('[{"filename":"zen.tgz"}]')).toBe("zen.tgz");
	expect(packedFilename('{"@oh-my-pi-zen/pi-ai":{"filename":"zen.tgz"}}')).toBe("zen.tgz");
	expect(() => packedFilename("{}")).toThrow("Expected one npm pack result");
});
