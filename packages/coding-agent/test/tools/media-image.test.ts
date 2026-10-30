import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type Api, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { MediaJobUnsettledError } from "@oh-my-pi/pi-ai/error";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { refreshMediaKinds } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { generateImageMedia, type ImageParams } from "@oh-my-pi/pi-coding-agent/tools/media-image";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { hasFsCode, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const generatedImagePaths: string[] = [];
const PNG_DATA = Buffer.from("catalog-image").toString("base64");
const WEBP_DATA = Buffer.from("hosted-image").toString("base64");
/** A real 3x2 PNG, for the paths that decode the image. */
const REAL_PNG_DATA = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3).toBase64();

afterAll(async () => {
	await Promise.all(generatedImagePaths.map(imagePath => removeWithRetries(imagePath)));
});

function catalogModel(provider: string, id: string, api: Api, kind: "chat" | "image" = "image"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: kind === "image" ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function createRegistry(models: Model<Api>[], credentials: Record<string, string | undefined> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const model of models) {
		const credential = credentials[model.provider];
		if (credential !== undefined) authStorage.keys.setRuntime(model.provider, credential);
		else if (!(model.provider in credentials)) authStorage.keys.setRuntime(model.provider, `key-${model.provider}`);
	}
	const registry = new ModelRegistry(authStorage);
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	registry.find = (provider, modelId) => models.find(model => model.provider === provider && model.id === modelId);
	return registry;
}

const mediaRow = (kind: string) => ({ id: `fal/${kind}`, name: kind, kind, category: kind, description: "" });

interface ContextOptions {
	models: Model<Api>[];
	settings?: Settings;
	fetch: FetchImpl;
	activeModel?: Model<Api>;
	credentials?: Record<string, string | undefined>;
}

function createContext(options: ContextOptions): MediaContext {
	return {
		fetch: options.fetch,
		sessionManager: SessionManager.inMemory("/tmp"),
		modelRegistry: createRegistry(options.models, options.credentials),
		model: options.activeModel,
		settings: options.settings ?? Settings.isolated(),
	};
}

function imageResponse(mediaType = "image/png"): Response {
	return new Response(JSON.stringify({ data: [{ b64_json: PNG_DATA, media_type: mediaType }] }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function hostedResponse(): Response {
	return new Response(
		JSON.stringify({
			output: [
				{
					type: "image_generation_call",
					result: WEBP_DATA,
					revised_prompt: "catalog-hosted prompt",
					status: "completed",
				},
			],
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

async function generate(ctx: MediaContext, params: Partial<ImageParams> = {}) {
	const outcome = await generateImageMedia({ subject: "a lighthouse", ...params }, ctx, undefined);
	generatedImagePaths.push(...outcome.details.imagePaths);
	return outcome;
}

function imageRole(primary: Model<Api>, fallback?: Model<Api>): Settings {
	return Settings.isolated({
		modelRoles: { image: `${primary.provider}/${primary.id}` },
		...(fallback ? { "retry.fallbackChains": { image: [`${fallback.provider}/${fallback.id}`] } } : {}),
	});
}

function imageClient(
	opts: Omit<ContextOptions, "fetch">,
	respond: (index: number) => Response = () => imageResponse(),
) {
	const requests: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
	const ctx = createContext({
		...opts,
		fetch: async (input, init) => {
			requests.push({
				url: String(input),
				body: JSON.parse(String(init?.body)),
				headers: new Headers(init?.headers),
			});
			return respond(requests.length - 1);
		},
	});
	return { ctx, requests, run: (params?: Partial<ImageParams>) => generate(ctx, params) };
}

const first = catalogModel("deepinfra", "first-image", "openai-images");
const second = catalogModel("openrouter", "second-image", "openrouter-images");
const xai = catalogModel("xai", "grok-imagine-image", "openai-images");
const active = catalogModel("xai", "grok-4.5", "openai-responses", "chat");
const xaiGenerate = "https://xai.example/v1/images/generations";
const codexImage = catalogModel("openai-codex", "gpt-image-2", "openai-codex-responses");
const codexCarrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
const completed = (output: object[]) => ({ type: "response.completed", response: { output } });
const imageItem = (result: string) => ({ type: "image_generation_call", result });
function codexResponse(...events: object[]) {
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
function codexClient(respond: () => Response) {
	return imageClient({ models: [codexImage, codexCarrier], settings: imageRole(codexImage) }, respond);
}

const input = [{ data: PNG_DATA, mime_type: "image/png" }];

describe("image requests by catalog model", () => {
	afterEach(() => vi.restoreAllMocks());

	it("offline skips a foreign image backend and uses a same-provider fallback", async () => {
		const settings = Settings.isolated({
			"models.offline": true,
			modelRoles: { image: "deepinfra/first-image" },
			"retry.fallbackChains": { image: ["xai/grok-imagine-image"] },
		});
		const { run, requests } = imageClient({ models: [first, xai, active], settings, activeModel: active });
		expect((await run()).details?.provider).toBe("xai");
		expect(requests.map(req => req.url)).toEqual([xaiGenerate]);
	});

	it("uses an explicit model override ahead of the configured role", async () => {
		const { run, requests } = imageClient({ models: [first, second], settings: imageRole(first, second) });
		expect((await run({ model: "openrouter/second-image" })).details?.model).toBe("second-image");
		expect(requests.map(req => req.url)).toEqual(["https://openrouter.example/v1/images"]);
	});

	it("reaches Stencil's image model by default, after any other image provider", async () => {
		// Cloud runs no hosted image tool, so a Stencil GPT session must not carry the request itself.
		const session = catalogModel("stencil", "openai/gpt-6.3-astra", "openai-responses", "chat");
		const stencil = [
			session,
			catalogModel("stencil", "xai/grok-imagine-image", "openai-images"),
			catalogModel("stencil", "xai/grok-imagine-image-2.0", "openai-images"),
		];
		const alone = imageClient({ models: stencil, activeModel: session });
		expect((await alone.run()).details).toMatchObject({ provider: "stencil", model: "xai/grok-imagine-image-2.0" });
		expect(alone.requests.map(req => req.url)).toEqual(["https://stencil.example/v1/images/generations"]);

		const flux = catalogModel("deepinfra", "black-forest-labs/FLUX-2-pro", "openai-images");
		const both = imageClient({ models: [...stencil, flux], activeModel: session });
		expect((await both.run()).details?.provider).toBe("deepinfra");
	});

	it("runs a fal model on the omp pass by selector and by role, never by default", async () => {
		const fal = catalogModel("stencil", "fal/openai/gpt-image-2", "openai-images");
		const curated = catalogModel("stencil", "xai/grok-imagine-image-2.0", "openai-images");
		const ran = async (settings?: Settings, params?: Partial<ImageParams>) => {
			const sent: unknown[] = [];
			const fetch: FetchImpl = async (input, init) => {
				sent.push([String(input), JSON.parse(String(init?.body)).model]);
				return imageResponse();
			};
			await generate(createContext({ models: [fal, curated], settings, fetch }), params);
			return sent;
		};
		const url = "https://stencil.example/v1/images/generations";
		expect(await ran(undefined, { model: `stencil/${fal.id}` })).toEqual([[url, fal.id]]);
		expect(await ran(imageRole(fal))).toEqual([[url, fal.id]]);
		expect(await ran()).toEqual([[url, curated.id]]);
	});

	it("does not pay another model for an image whose job is still running", async () => {
		const fal = catalogModel("stencil", "fal/slow", "openai-images");
		const fallback = catalogModel("deepinfra", "fast", "openai-images");
		const urls: string[] = [];
		const fetch: FetchImpl = async input => {
			urls.push(String(input));
			return Response.json({ error: { type: "job_running", message: "running", jobId: "job_9" } }, { status: 504 });
		};
		const ctx = createContext({ models: [fal, fallback], settings: imageRole(fal, fallback), fetch });
		const failure = async () => {
			urls.length = 0;
			const error = await generate(ctx).catch((cause: Error) => cause);
			expect(urls).toEqual(["https://stencil.example/v1/images/generations"]);
			return error instanceof Error ? error.message : "";
		};
		const saved = process.env.STENCIL_CLOUD_URL;
		process.env.STENCIL_CLOUD_URL = "https://job-hint.example.test";
		try {
			// Without a hosted roster the tool has no `job` op to point at.
			const unlisted = await failure();
			expect(unlisted).toContain("job_9");
			expect(unlisted).not.toContain("media.job");
			const listed: FetchImpl = async input =>
				Response.json({
					data: new URL(String(input)).searchParams.get("kind") === "image" ? [mediaRow("image")] : [],
				});
			await refreshMediaKinds({ authStorage: ctx.modelRegistry.authStorage, sessionId: undefined, fetch: listed });
			expect(await failure()).toContain('media.job.get("job_9")');

			// Neither an earlier HTTP failure nor a paid sibling may obscure a job's recovery operation.
			await using dir = await TempDir.create("omp-pending-images-");
			const batch = imageClient({ models: [fal, fallback], settings: imageRole(fal, fallback) }, index => {
				if (index === 0) return new Response("busy", { status: 503 });
				if (index === 1) return Response.json({ data: [{ b64_json: REAL_PNG_DATA }], usage: { cost: 0.5 } });
				const type = index === 2 ? "job_running" : "billing_outcome_unknown";
				return Response.json({ error: { type, jobId: `job_${index}` } }, { status: 504 });
			});
			const error = await batch
				.run({ count: 4, output_path: path.join(dir.path(), "frame.png") })
				.catch((cause: unknown) => cause);
			if (!(error instanceof MediaJobUnsettledError)) throw new Error("Expected an unsettled job");
			expect(batch.requests).toHaveLength(4);
			expect(error.message).toContain('media.job.get("job_2")');
			expect(error.message).toContain('media.job.get("job_3")');
			const savedPath = path.join(dir.path(), "frame-2.png");
			expect(error.message).toContain(savedPath);
			expect((await Bun.file(savedPath).bytes()).toBase64()).toBe(REAL_PNG_DATA);
			expect(batch.ctx.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toMatchObject([
				{ provider: "stencil", stopReason: "error", usage: { cost: { total: 0.5 } } },
			]);
		} finally {
			if (saved === undefined) delete process.env.STENCIL_CLOUD_URL;
			else process.env.STENCIL_CLOUD_URL = saved;
		}
	});

	it("tries the session model's image swap before the default chain", async () => {
		const openai = catalogModel("openai", "gpt-image-2", "openai-responses");
		const { run, requests } = imageClient({ models: [openai, xai, active], activeModel: active });
		expect((await run()).details?.provider).toBe("xai");
		expect(requests.map(req => req.url)).toEqual([xaiGenerate]);
	});

	it.each([
		[first, { deepinfra: undefined }],
		[catalogModel("custom", "unsupported-image", "openai-completions"), {}],
	] as const)("skips unusable $0.id and continues the chain", async (primary, credentials) => {
		const { run, requests } = imageClient({
			models: [primary, second],
			settings: imageRole(primary, second),
			credentials,
		});
		const result = await run();
		expect(result.details.model).toBe("second-image");
		expect(result.details.failures?.[0]).toMatchObject({
			model: `${primary.provider}/${primary.id}`,
			reason: expect.stringContaining(primary === first ? "Credentials" : "Unsupported"),
		});
		expect(requests.map(req => req.url)).toEqual(["https://openrouter.example/v1/images"]);
	});

	it("advances after provider HTTP failures and aggregates an exhausted chain", async () => {
		const opts = { models: [first, second], settings: imageRole(first, second) };
		const succeeded = imageClient(opts, index =>
			index === 0 ? new Response("first failed", { status: 503 }) : imageResponse(),
		);
		const outcome = await succeeded.run();
		expect(outcome.details.model).toBe("second-image");
		expect(outcome.details.failures?.[0]?.reason).toContain("first failed");
		expect(outcome.content[0]).toMatchObject({
			text: expect.stringContaining("Completed by openrouter/second-image after deepinfra/first-image"),
		});

		const gatewayPage = `<!DOCTYPE html><body>${"<p>Bad gateway</p>\n".repeat(500)}</body>`;
		const failed = imageClient(opts, index =>
			index === 0
				? Response.json({ error: { message: "Duplicate parameter: 'image'." } }, { status: 400 })
				: new Response(gatewayPage, { status: 502 }),
		);
		const error = await failed.run().catch((cause: unknown) => cause);
		if (!(error instanceof AggregateError)) throw new Error("Expected an exhausted image chain");
		expect(error.errors).toHaveLength(2);
		expect(error.message).toContain("deepinfra/first-image image request failed (400): Duplicate parameter: 'image'");
		expect(error.message).toContain("openrouter/second-image image request failed (502)");
		expect(error.message).not.toContain("\n");
		expect(error.message.length).toBeLessThan(gatewayPage.length / 4);
	});

	it("saves paid images in their original slots and journals partial usage without retrying the batch", async () => {
		await using dir = await TempDir.create("omp-partial-images-");
		const out = path.join(dir.path(), "frame.png");
		const last = path.join(dir.path(), "frame-3.png");
		const { run, requests, ctx } = imageClient(
			{ models: [first, second], settings: imageRole(first, second) },
			index =>
				index === 1
					? new Response("gateway unavailable", { status: 503 })
					: Response.json({
							data: [{ b64_json: REAL_PNG_DATA }],
							usage: { input_tokens: 5, output_tokens: 12, cost: 0.25 },
						}),
		);
		const error = await run({ count: 3, output_path: out }).catch((cause: unknown) => cause);
		if (!(error instanceof Error)) throw new Error("A partial batch must not return success");
		expect(requests.map(request => request.body.model)).toEqual([first.id, first.id, first.id]);
		expect(error.message).toContain("2 of 3");
		expect(error.message).toMatch(/#2: .*gateway unavailable/);
		expect(error.message).toMatch(/do not retry/i);
		for (const file of [out, last]) {
			expect(error.message).toContain(file);
			expect((await Bun.file(file).bytes()).toBase64()).toBe(REAL_PNG_DATA);
		}
		const ledger = ctx.sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(ledger).toMatchObject([
			{
				purpose: "image-gen",
				model: first.id,
				stopReason: "error",
				usage: { input: 10, output: 24, cost: { total: 0.5 } },
			},
		]);
		expect(ledger[0]?.completion).toBeUndefined();
	});

	it("advances the batch to the next model when every request failed over HTTP", async () => {
		const { run, requests } = imageClient({ models: [first, second], settings: imageRole(first, second) }, index =>
			index < 2 ? new Response("gateway unavailable", { status: 503 }) : imageResponse(),
		);
		const { details } = await run({ count: 2 });
		expect(requests.map(request => request.body.model)).toEqual([first.id, first.id, second.id, second.id]);
		expect(details).toMatchObject({ model: second.id, imageCount: 2 });
		expect(details.failures?.[0]?.reason).toContain("gateway unavailable");
	});

	it("propagates transport I/O failures without trying the next model", async () => {
		const { run, requests } = imageClient({ models: [first, second], settings: imageRole(first, second) }, () => {
			throw new TypeError("socket closed");
		});
		await expect(run()).rejects.toThrow("socket closed");
		expect(requests).toHaveLength(1);
	});

	it("falls back from missing OpenAI edits to generations, forwarding the selected model and references", async () => {
		const { run, requests } = imageClient({ models: [first], settings: imageRole(first) }, index =>
			index === 0 ? new Response("missing edits", { status: 404 }) : imageResponse(),
		);
		await run({ images: input });
		expect(requests.map(req => req.url)).toEqual([
			"https://deepinfra.example/v1/images/edits",
			"https://deepinfra.example/v1/images/generations",
		]);
		const [edit, fallback] = requests.map(req => req.body);
		expect(edit).toMatchObject({
			model: "first-image",
			images: [{ image_url: `data:image/png;base64,${PNG_DATA}` }],
		});
		expect(edit).not.toHaveProperty("input_references");
		expect(fallback).toEqual(edit);
	});

	it("uses OpenRouter native images with edit references and response media types", async () => {
		const { run, requests } = imageClient({ models: [second], settings: imageRole(second) }, () =>
			imageResponse("image/webp"),
		);
		const result = await run({ images: input, aspect_ratio: "16:9" });
		expect(requests[0]?.body).toMatchObject({
			model: "second-image",
			aspect_ratio: "16:9",
			input_references: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_DATA}` } }],
		});
		expect(requests[0]?.body).not.toHaveProperty("n");
		expect(result.content).toEqual([
			expect.objectContaining({ type: "text" }),
			{ type: "image", data: PNG_DATA, mimeType: "image/webp" },
		]);
		expect(result.details).toMatchObject({ imagePaths: [expect.any(String)] });
	});

	it("uses the selected Gemini catalog id and base URL", async () => {
		const model = catalogModel("google", "gemini-selected-image", "google-generative-ai");
		const { run, requests } = imageClient({ models: [model], settings: imageRole(model) }, () =>
			Response.json({
				candidates: [{ content: { parts: [{ inlineData: { data: PNG_DATA, mimeType: "image/png" } }] } }],
			}),
		);
		expect((await run()).details?.model).toBe("gemini-selected-image");
		expect(requests[0]?.url).toBe("https://google.example/v1/models/gemini-selected-image:generateContent");
	});

	it("routes OpenAI hosted images through the active same-provider carrier", async () => {
		const image = catalogModel("openai", "gpt-image-selected", "openai-responses");
		const carrier = catalogModel("openai", "gpt-5.5", "openai-responses", "chat");
		const { run, requests } = imageClient(
			{ models: [image, carrier], activeModel: carrier, settings: imageRole(image) },
			hostedResponse,
		);
		expect((await run()).details?.model).toBe("gpt-image-selected");
		expect(requests[0]?.body).toMatchObject({
			model: "gpt-5.5",
			tools: [{ type: "image_generation", model: "gpt-image-selected" }],
		});
	});

	it.each(["my-proxy", "litellm"])(
		"lets %s generate via a hosted session model without its swap target",
		async provider => {
			const model = catalogModel(provider, "gpt-5.6-sol", "openai-responses", "chat");
			const { ctx, run, requests } = imageClient({ models: [model], activeModel: model }, hostedResponse);
			expect((await run()).details?.imageCount).toBe(1);
			expect(requests[0]?.body).toMatchObject({ model: "gpt-5.6-sol", tools: [{ type: "image_generation" }] });
			expect((requests[0]?.body.tools as object[] | undefined)?.[0]).not.toHaveProperty("model");
			if (provider === "litellm")
				expect(requests[0]?.headers.get("x-litellm-session-id")).toBe(ctx.sessionManager.getSessionId());
		},
	);

	it("uses a Codex carrier without sending an image tool model, and reports the backend configuration", async () => {
		const { run, requests } = codexClient(() =>
			codexResponse(
				{ type: "response.output_item.done", item: { ...imageItem(WEBP_DATA), size: "1774x887", quality: "low" } },
				{
					type: "response.completed",
					response: {
						output: [],
						tools: [{ type: "image_generation", model: "gpt-image-2-codex", size: "auto", quality: "auto" }],
					},
				},
			),
		);
		const result = await run({ aspect_ratio: "16:9" });
		expect(requests[0]?.body).toMatchObject({ model: "gpt-5.5", tools: [{ type: "image_generation" }] });
		expect((requests[0]?.body.tools as object[] | undefined)?.[0]).not.toHaveProperty("model");
		expect(result.details?.model).toBe("gpt-image-2-codex");
		expect(result.content[1]).toMatchObject({ type: "image", data: WEBP_DATA });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Model: gpt-image-2-codex (catalog entry openai-codex/gpt-image-2)");
		expect(text).toContain("(1774x887, quality low)");
	});

	it("does not send references to the session provider when a configured chain is exhausted", async () => {
		const { run, requests } = imageClient(
			{
				models: [first, active, xai],
				activeModel: active,
				settings: Settings.isolated({
					modelRoles: { image: "deepinfra/first-image" },
					"retry.fallbackChains": { image: [] },
				}),
			},
			() => new Response("busy", { status: 503 }),
		);
		await expect(run({ images: input })).rejects.toThrow("busy");
		expect(requests.map(request => request.url)).toEqual(["https://deepinfra.example/v1/images/edits"]);
	});

	it("skips incompatible models before sending a transparent image request", async () => {
		const legacy = catalogModel("legacy", "dall-e-3", "openai-images");
		const relay = catalogModel("relay", "gpt-image-2", "openai-images");
		const { run, requests } = imageClient({ models: [legacy, relay], settings: imageRole(legacy, relay) });
		const result = await run({ background: "transparent" });
		expect(requests.map(request => request.url)).toEqual(["https://relay.example/v1/images/generations"]);
		expect(requests[0]?.body).toMatchObject({ background: "transparent", output_format: "png", quality: "high" });
		expect(result.details.failures?.[0]).toMatchObject({
			model: "legacy/dall-e-3",
			reason: expect.stringContaining("transparent"),
		});
	});

	it.each([false, true])(
		"isolates OAuth and gateway credentials on fallback (gateway first: %s)",
		async relayFirst => {
			const relay = catalogModel("relay", "gpt-image-2", "openai-images");
			const { run, requests } = imageClient(
				{
					models: [relay, codexImage, codexCarrier],
					settings: relayFirst ? imageRole(relay, codexImage) : imageRole(codexImage, relay),
					credentials: { "openai-codex": "oauth-codex", relay: "relay-key" },
				},
				index =>
					index === 0
						? new Response("unavailable", { status: 503 })
						: relayFirst
							? codexResponse(completed([imageItem(REAL_PNG_DATA)]))
							: imageResponse(),
			);
			const outcome = await run({ background: "transparent" });
			expect(outcome.details.provider).toBe(relayFirst ? "openai-codex" : "relay");
			expect(requests).toHaveLength(2);
			const codex = requests[relayFirst ? 1 : 0]!;
			const gateway = requests[relayFirst ? 0 : 1]!;
			expect(codex.headers.get("authorization")).toBe("Bearer oauth-codex");
			expect(codex.body.tools).toMatchObject([
				{ type: "image_generation", background: "transparent", output_format: "png", quality: "high" },
			]);
			expect(gateway.headers.get("authorization")).toBe("Bearer relay-key");
			expect(gateway.url).toBe("https://relay.example/v1/images/generations");
		},
	);

	it("loads a models.yml Images API entry with the gateway key, URL and custom headers", async () => {
		const temp = TempDir.createSync("omp-image-registry-");
		try {
			const configPath = path.join(temp.path(), "models.yml");
			await Bun.write(
				configPath,
				"providers:\n  gateway:\n    baseUrl: https://gateway.example/v1\n    apiKey: fixture-gateway-key\n    headers:\n      X-Team: artwork\n    models:\n      - id: gpt-image-2\n        api: openai-images\n",
			);
			const registry = new ModelRegistry(createInMemoryAuthStorage(), configPath);
			const model = registry.find("gateway", "gpt-image-2")!;
			expect(model.kind).toBe("image");
			const { ctx, requests } = imageClient({ models: [model], settings: imageRole(model) });
			await generate({ ...ctx, modelRegistry: registry });
			expect(requests[0]?.url).toBe("https://gateway.example/v1/images/generations");
			expect(requests[0]?.headers.get("authorization")).toBe("Bearer fixture-gateway-key");
			expect(requests[0]?.headers.get("x-team")).toBe("artwork");
		} finally {
			temp.removeSync();
		}
	});

	it("reports the actual dimensions and unreported quality, with distinct files for concurrent calls", async () => {
		const { run } = imageClient({ models: [first], settings: imageRole(first) }, () =>
			Response.json({ size: "900x800", data: [{ b64_json: REAL_PNG_DATA }] }),
		);
		const [a, b] = await Promise.all([run(), run()]);
		expect(a.details.imagePaths[0]).not.toBe(b.details.imagePaths[0]);
		expect(a.details.files[0]).toMatchObject({ width: 3, height: 2 });
		expect(a.content[0]).toMatchObject({ text: expect.stringContaining("3x2, quality unreported") });
		for (const outcome of [a, b])
			expect((await Bun.file(outcome.details.imagePaths[0]!).bytes()).toBase64()).toBe(REAL_PNG_DATA);
	});

	it("fails when Codex returns no image", async () => {
		await expect(codexClient(() => codexResponse(completed([]))).run()).rejects.toThrow(/returned no image/);
	});

	it.each([
		[{ aspect_ratio: "3:2" }, "landscape image, 3:2 aspect ratio", "1536x1024"],
		[{ image_size: "1024x1536" }, "portrait image, 1024x1536 pixels", "1024x1536"],
	] as const)("sends the Codex size in the prompt and tool: %j", async (param, description, size) => {
		const { run, requests } = codexClient(() => codexResponse(completed([imageItem(REAL_PNG_DATA)])));
		const result = await run({ subject: "apple", ...param });
		expect(requests[0]?.body).toMatchObject({
			input: [{ content: [{ text: `apple.\n\nOutput format: ${description}.` }] }],
			tools: [{ size }],
		});
		if (!("image_size" in param)) return;
		const image = result.content[1];
		if (image?.type !== "image") throw new Error("Expected an image");
		const dimensions = { width: 1024, height: 1536 };
		expect(await new Bun.Image(Buffer.from(image.data, "base64")).metadata()).toMatchObject(dimensions);
		expect(await new Bun.Image(fs.readFileSync(result.details!.imagePaths![0]!)).metadata()).toMatchObject(
			dimensions,
		);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a FIFO image input before reading or contacting the provider",
		async () => {
			// Real kernel FIFO I/O cannot be driven by fake timers; the race proves the async read rejects boundedly.
			const tempDir = TempDir.createSync("omp-image-special-file-");
			const fifo = path.join(tempDir.path(), "input.png");
			try {
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				let fetchCalls = 0;
				const model = catalogModel("deepinfra", "test-image", "openai-images");
				const ctx = createContext({
					models: [model],
					settings: Settings.isolated(),
					fetch: async () => {
						fetchCalls++;
						return imageResponse();
					},
				});
				const loading = generateImageMedia(
					{ subject: "edit", model: "deepinfra/test-image", images: [{ path: fifo }] },
					ctx,
					undefined,
				).then(
					() => undefined,
					error => error,
				);
				const outcome = await Promise.race([loading, Bun.sleep(1_500).then(() => "HUNG" as const)]);
				if (outcome === "HUNG") {
					try {
						fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
					} catch (error) {
						if (!hasFsCode(error, "ENXIO")) throw error;
					}
					await loading;
				}
				expect(outcome).toBeInstanceOf(Error);
				expect(outcome).toHaveProperty(
					"message",
					`Cannot load '${fifo}': it is a FIFO, not a regular file or directory.`,
				);
				expect(fetchCalls).toBe(0);
			} finally {
				tempDir.removeSync();
			}
		},
		10_000,
	);
});
