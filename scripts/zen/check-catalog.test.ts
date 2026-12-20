import { expect, test } from "bun:test";
import { encodeModelCatalog, openModelCatalog } from "@oh-my-pi/pi-catalog/model-catalog-format";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { checkCatalog } from "./check-catalog";

const search = getBundledModel("web", "public")!;
const anysearch = getBundledModel("web", "anysearch")!;
const catalog = (web: Record<string, Model<Api>>) => openModelCatalog(JSON.parse(encodeModelCatalog({ web })));

test("rejects losing metadata or a whole upstream row even when the generated catalog still decodes", () => {
	const upstream = catalog({ public: { ...search, tps: 24 } });
	expect(() => checkCatalog(upstream, catalog({ public: search, anysearch }))).toThrow("web/public");
	expect(() => checkCatalog(upstream, catalog({ anysearch }))).toThrow("web/public");
});

test("rejects a missing Zen search engine and accidental additions outside its row", () => {
	const upstream = catalog({ public: search });
	expect(() => checkCatalog(upstream, upstream)).toThrow("web/anysearch");
	expect(() =>
		checkCatalog(upstream, catalog({ public: search, anysearch, stray: { ...search, id: "stray" } })),
	).toThrow("web/stray");
});
