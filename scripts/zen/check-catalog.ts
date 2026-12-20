#!/usr/bin/env bun
import { isDeepStrictEqual } from "node:util";
import {
	getCatalogProvider,
	getCatalogProviders,
	openModelCatalog,
	type ModelCatalog,
} from "@oh-my-pi/pi-catalog/model-catalog-format";

/** Zen adds one search engine; no existing upstream row should be regenerated differently. */
export function checkCatalog(upstream: ModelCatalog, zen: ModelCatalog): void {
	const providers = new Set([...getCatalogProviders(upstream), ...getCatalogProviders(zen)]);
	for (const provider of providers) {
		const before = getCatalogProvider(upstream, provider);
		const after = getCatalogProvider(zen, provider);
		if (!before || !after) throw new Error(`Unexpected catalog provider change: ${provider}`);
		for (const id in before) {
			if (!isDeepStrictEqual(before[id], after[id]))
				throw new Error(`Changed or missing upstream model: ${provider}/${id}`);
		}
		for (const id in after) {
			if (Object.hasOwn(before, id) || (provider === "web" && id === "anysearch")) continue;
			throw new Error(`Unexpected extra model: ${provider}/${id}`);
		}
	}
	if (getCatalogProvider(zen, "web")?.anysearch?.api !== "web-search") {
		throw new Error("Missing web/anysearch search engine");
	}
}

if (import.meta.main) {
	checkCatalog(
		openModelCatalog(await Bun.stdin.json()),
		openModelCatalog(await Bun.file("packages/catalog/src/models.json").json()),
	);
	console.log("Zen catalog preserves the upstream models and includes web/anysearch.");
}
