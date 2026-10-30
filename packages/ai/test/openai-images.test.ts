import { describe, expect, test } from "bun:test";
import { generateImage, ImageBatchError } from "@oh-my-pi/pi-ai/images";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { generateOpenAIImage } from "../src/images/openai-images";
import type { FetchImpl } from "../src/types";

const IMAGE_DATA = Buffer.from("image bytes").toString("base64");
const INPUT_IMAGE = { data: IMAGE_DATA, mimeType: "image/png" };

function imageModel(provider: string, id: string) {
	return buildModel({
		id,
		name: id,
		api: "openai-images",
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind: "image",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	} satisfies ModelSpec<"openai-images">);
}

function imageResponse(status = 200): Response {
	const body =
		status === 200
			? { data: [{ b64_json: IMAGE_DATA }] }
			: { error: { message: "UnsupportedParamsError: response_format is not supported" } };
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("an incomplete batch rejects with the original image slots and usage from all received replies", async () => {
	let calls = 0;
	const batch = generateImage(
		imageModel("gateway", "gpt-image-2"),
		{ prompt: "frames", count: 4 },
		{
			apiKey: "test",
			fetch: async () => {
				const slot = ++calls;
				if (slot === 1) return new Response("gateway busy", { status: 503 });
				return Response.json({
					data: slot === 3 ? [] : [{ b64_json: Buffer.from(`frame ${slot}`).toBase64() }],
					usage: { input_tokens: slot, output_tokens: 10, cost: 0.25 },
				});
			},
		},
	);
	const error = await batch.catch((cause: unknown) => cause);
	if (!(error instanceof ImageBatchError)) throw new Error("Expected a recoverable batch failure");
	expect(error.imageSlots).toEqual([1, 3]);
	expect(error.partial?.images.map(image => Buffer.from(image.data, "base64").toString())).toEqual([
		"frame 2",
		"frame 4",
	]);
	expect(error.partial?.usage).toMatchObject({ input: 9, output: 30, totalTokens: 39, cost: { total: 0.75 } });
	expect(error.failures.map(failure => failure.index)).toEqual([0, 2]);
	expect(error.failures[0]?.error).toMatchObject({ status: 503 });
	expect(error.message).toContain("gateway busy");
	expect(error.message).toContain("no image");
});

test("an earlier HTTP failure cannot make a transport failure eligible for batch replay", async () => {
	let calls = 0;
	const batch = generateImage(
		imageModel("gateway", "gpt-image-2"),
		{ prompt: "frames", count: 2 },
		{
			apiKey: "test",
			fetch: async () => {
				if (++calls === 1) return new Response("gateway busy", { status: 503 });
				throw new TypeError("socket closed");
			},
		},
	);
	await expect(batch).rejects.toThrow("socket closed");
});

describe("OpenAI-compatible image response_format", () => {
	test("GPT Image generation of a dated snapshot succeeds through a strict gateway", async () => {
		const model = imageModel("gateway", "gpt-image-2.5-2026-08-01");
		let body: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			const requestBody: Record<string, unknown> = JSON.parse(String(init?.body));
			body = requestBody;
			const valid =
				!("response_format" in requestBody) &&
				requestBody.background === "transparent" &&
				requestBody.output_format === "png" &&
				requestBody.quality === "high";
			return imageResponse(valid ? 200 : 400);
		};

		const result = await generateOpenAIImage(
			model,
			{ prompt: "a cat", background: "transparent" },
			{ apiKey: "test", fetch },
		);

		expect(body?.model).toBe("gpt-image-2.5-2026-08-01");
		expect(body).not.toHaveProperty("response_format");
		expect(body).toMatchObject({ background: "transparent", quality: "high", output_format: "png" });
		expect(result.images[0]?.data).toBe(IMAGE_DATA);
	});

	test("ChatGPT Image JSON edits satisfy a strict OpenAI-compatible gateway", async () => {
		const model = imageModel("gateway", "chatgpt-image-latest");
		const fetch: FetchImpl = async (input, init) => {
			expect(String(input)).toBe("https://gateway.example/v1/images/edits");
			const body: Record<string, unknown> = JSON.parse(String(init?.body));
			if (!Array.isArray(body.images)) {
				return Response.json({ error: { message: "Missing required parameter: 'images'" } }, { status: 400 });
			}
			expect(body.images).toEqual([{ image_url: `data:image/png;base64,${IMAGE_DATA}` }]);
			expect(body).not.toHaveProperty("input_references");
			return imageResponse("response_format" in body ? 400 : 200);
		};

		const result = await generateOpenAIImage(
			model,
			{ prompt: "paint this", inputImages: [INPUT_IMAGE] },
			{ apiKey: "test", fetch },
		);

		expect(result.images[0]?.data).toBe(IMAGE_DATA);
	});

	test("OpenAI GPT Image multipart edits omit the unsupported form field", async () => {
		const model = imageModel("openai", "gpt-image-1");
		let form: FormData | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			if (!(init?.body instanceof FormData)) throw new Error("Expected multipart image edit");
			form = init.body;
			return imageResponse(form.has("response_format") ? 400 : 200);
		};

		const result = await generateOpenAIImage(
			model,
			{ prompt: "paint this", inputImages: [INPUT_IMAGE] },
			{ apiKey: "test", fetch },
		);

		expect(form?.get("model")).toBe("gpt-image-1");
		expect(form?.get("image")).toBeInstanceOf(File);
		expect(form?.has("response_format")).toBe(false);
		expect(form?.has("n")).toBe(false);
		expect(result.images[0]?.data).toBe(IMAGE_DATA);
	});

	test("OpenAI multipart edits send multiple input images as an image[] array", async () => {
		const model = imageModel("openai", "gpt-image-1");
		let form: FormData | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			if (!(init?.body instanceof FormData)) throw new Error("Expected multipart image edit");
			form = init.body;
			if (form.getAll("image").length > 1) {
				return new Response(
					JSON.stringify({ error: { message: "Duplicate parameter: 'image'.", code: "duplicate_parameter" } }),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return imageResponse();
		};

		const result = await generateOpenAIImage(
			model,
			{ prompt: "combine these", inputImages: [INPUT_IMAGE, INPUT_IMAGE] },
			{ apiKey: "test", fetch },
		);

		expect(form?.has("image")).toBe(false);
		expect(form?.getAll("image[]")).toHaveLength(2);
		expect(result.images[0]?.data).toBe(IMAGE_DATA);
	});

	test("non-GPT image generation and JSON edits retain response_format", async () => {
		const model = imageModel("gateway", "flux-1");
		const bodies: Array<Record<string, unknown>> = [];
		const fetch: FetchImpl = async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			return imageResponse();
		};

		await generateOpenAIImage(model, { prompt: "a cat" }, { apiKey: "test", fetch });
		await generateOpenAIImage(model, { prompt: "paint", inputImages: [INPUT_IMAGE] }, { apiKey: "test", fetch });

		expect(bodies[0]?.response_format).toBe("b64_json");
		expect(bodies[1]?.response_format).toBe("b64_json");
	});

	test("xAI image generation retains response_format", async () => {
		const model = imageModel("xai", "grok-imagine-image");
		let body: Record<string, unknown> | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			body = JSON.parse(String(init?.body));
			return imageResponse();
		};

		await generateOpenAIImage(model, { prompt: "a cat" }, { apiKey: "test", fetch });

		expect(body?.response_format).toBe("b64_json");
		expect(body?.resolution).toBe("1k");
	});

	test("DALL-E multipart edits omit unsupported rendering fields", async () => {
		const model = imageModel("openai", "dall-e-2");
		let form: FormData | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			if (!(init?.body instanceof FormData)) throw new Error("Expected multipart image edit");
			form = init.body;
			const allowed: Record<string, true> = {
				model: true,
				prompt: true,
				response_format: true,
				size: true,
				image: true,
			};
			const valid = [...form.keys()].every(key => Object.hasOwn(allowed, key));
			return imageResponse(valid ? 200 : 400);
		};

		await generateOpenAIImage(
			model,
			{ prompt: "paint", inputImages: [INPUT_IMAGE], quality: "high", background: "opaque" },
			{ apiKey: "test", fetch },
		);

		expect(form?.get("response_format")).toBe("b64_json");
		expect(form?.has("quality")).toBe(false);
		expect(form?.has("background")).toBe(false);
		expect(form?.has("output_format")).toBe(false);
	});
	for (const id of ["dall-e-2", "dall-e-3"]) {
		test(`${id} generation defaults omit unsupported rendering fields`, async () => {
			const model = imageModel("gateway", id);
			let body: Record<string, unknown> | undefined;
			const fetch: FetchImpl = async (_input, init) => {
				body = JSON.parse(String(init?.body));
				const allowed: Record<string, true> = { model: true, prompt: true, response_format: true, size: true };
				return imageResponse(Object.keys(body!).every(key => Object.hasOwn(allowed, key)) ? 200 : 400);
			};
			await generateOpenAIImage(model, { prompt: "a cat" }, { apiKey: "test", fetch });
			expect(body).not.toHaveProperty("background");
			expect(body).not.toHaveProperty("output_format");
			expect(body).not.toHaveProperty("quality");
		});
	}
	for (const provider of ["gateway", "openai"]) {
		for (const [quality, expected] of [
			["low", "standard"],
			["medium", "standard"],
			["high", "hd"],
		] as const) {
			test(`${provider} DALL-E 3 maps ${quality} quality to ${expected}`, async () => {
				const model = imageModel(provider, "dall-e-3");
				let body: Record<string, unknown> | undefined;
				const fetch: FetchImpl = async (_input, init) => {
					body = JSON.parse(String(init?.body));
					return imageResponse(
						body?.quality === expected && !("background" in body!) && !("output_format" in body!) ? 200 : 400,
					);
				};
				await generateOpenAIImage(
					model,
					{ prompt: "a cat", quality, background: "opaque" },
					{ apiKey: "test", fetch },
				);
				expect(body?.quality).toBe(expected);
			});
		}
	}
});

test("derives xAI edit geometry from pixel dimensions and keeps all three typed references", async () => {
	const model = imageModel("xai-oauth", "grok-imagine-image");
	const sent: unknown[] = [];
	const run = (count: number) =>
		generateOpenAIImage(
			model,
			{ prompt: "paint", imageSize: "1200x800", inputImages: Array.from({ length: count }, () => INPUT_IMAGE) },
			{
				apiKey: "test",
				fetch: async (_input, init) => {
					sent.push(JSON.parse(String(init?.body)));
					return imageResponse();
				},
			},
		);
	await run(3);
	await expect(run(4)).rejects.toThrow("up to 3 reference images");
	expect(sent).toEqual([
		{
			model: model.id,
			prompt: "paint",
			response_format: "b64_json",
			aspect_ratio: "3:2",
			resolution: "2k",
			images: Array.from({ length: 3 }, () => ({ type: "image_url", url: `data:image/png;base64,${IMAGE_DATA}` })),
		},
	]);
});

test("a missing relay edit route keeps the complete wire request on generations", async () => {
	const model = { ...imageModel("gateway", "gpt-image-2"), requestModelId: "image-deployment" };
	const calls: { url: string; body: unknown; bearer: string | null }[] = [];
	let credential = 0;
	await generateOpenAIImage(
		model,
		{
			prompt: "blend",
			inputImages: [INPUT_IMAGE, { data: "YWJj", mimeType: "image/webp" }],
			background: "transparent",
			quality: "low",
		},
		{
			apiKey: () => `key-${++credential}`,
			fetch: async (input, init) => {
				calls.push({
					url: String(input),
					body: JSON.parse(String(init?.body)),
					bearer: new Headers(init?.headers).get("authorization"),
				});
				return calls.length === 1
					? Response.json({ error: { code: "route_not_found" } }, { status: 404 })
					: imageResponse();
			},
		},
	);
	const body = {
		model: "image-deployment",
		prompt: "blend",
		images: [{ image_url: `data:image/png;base64,${IMAGE_DATA}` }, { image_url: "data:image/webp;base64,YWJj" }],
		background: "transparent",
		output_format: "png",
		quality: "low",
	};
	expect(calls).toEqual([
		{ url: "https://gateway.example/v1/images/edits", body, bearer: "Bearer key-1" },
		{ url: "https://gateway.example/v1/images/generations", body, bearer: "Bearer key-1" },
	]);
});

test.each([
	["openai", "gpt-image-2", "route_not_found"],
	["xai", "grok-imagine-image", "route_not_found"],
	["stencil", "fal/flux-2", "route_not_found"],
	["gateway", "gpt-image-2", "model_not_found"],
] as const)("does not replay %s/%s edits on an incompatible 404 (%s)", async (provider, id, code) => {
	const calls: string[] = [];
	const edit = generateOpenAIImage(
		imageModel(provider, id),
		{ prompt: "paint", inputImages: [INPUT_IMAGE] },
		{
			apiKey: "test",
			fetch: async input => {
				calls.push(String(input));
				return Response.json({ error: { code, message: "not found" } }, { status: 404 });
			},
		},
	);
	await expect(edit).rejects.toMatchObject({ status: 404, code });
	expect(calls).toEqual([`https://${provider}.example/v1/images/edits`]);
});

test("combines actual image dimensions with item and response rendering metadata", async () => {
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
	const { images } = await generateOpenAIImage(
		imageModel("gateway", "gpt-image-2"),
		{ prompt: "paint", quality: "high" },
		{
			apiKey: "test",
			fetch: async () =>
				Response.json({
					size: "1024x1024",
					quality: "medium",
					data: [
						{ b64_json: png, size: "512x512" },
						{ b64_json: IMAGE_DATA, mime_type: "image/webp", quality: "low" },
					],
				}),
		},
	);
	expect(images).toEqual([
		{ data: png, mimeType: "image/png", size: "1x1", quality: "medium" },
		{ data: IMAGE_DATA, mimeType: "image/webp", size: "1024x1024", quality: "low" },
	]);
});

test("sends Stencil Cloud its aspect ratio, resolution and references, at most five", async () => {
	const requests: { url: string; body: Record<string, unknown> }[] = [];
	const model = imageModel("stencil", "xai/grok-imagine-image-2.0");
	const run = (count: number, imageSize?: string, aspectRatio?: string) =>
		generateOpenAIImage(
			model,
			{
				prompt: "paint",
				aspectRatio,
				imageSize,
				inputImages: Array.from({ length: count }, () => INPUT_IMAGE),
			},
			{
				apiKey: "test",
				fetch: async (input, init) => {
					requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
					return imageResponse();
				},
			},
		);
	const body = { model: "xai/grok-imagine-image-2.0", prompt: "paint", response_format: "b64_json" };
	await run(0, "1024x1024", "16:9");
	await run(5, "1536x1024");
	await expect(run(6)).rejects.toThrow("stencil image edits accept up to 5 reference images; got 6");
	expect(requests).toEqual([
		{
			url: "https://stencil.example/v1/images/generations",
			body: { ...body, aspect_ratio: "16:9", resolution: "1k" },
		},
		{
			url: "https://stencil.example/v1/images/edits",
			body: {
				...body,
				aspect_ratio: "3:2",
				resolution: "2k",
				images: Array.from({ length: 5 }, () => ({ image_url: `data:image/png;base64,${IMAGE_DATA}` })),
			},
		},
	]);
});

test("merges compat.extraBody into generations and JSON edit bodies", async () => {
	const extraBody = { watermark: false, seed: 7, n: 4 };
	const model = buildModel({
		id: "sensenova-u1.6-lite",
		name: "sensenova-u1.6-lite",
		api: "openai-images",
		provider: "sensenova",
		baseUrl: "https://sensenova.example/v1",
		kind: "image",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		compat: { extraBody },
	} satisfies ModelSpec<"openai-images">);

	const bodies: Array<Record<string, unknown>> = [];
	const fetch: FetchImpl = async (input, init) => {
		expect(String(input)).toContain("/images/");
		bodies.push(JSON.parse(String(init?.body)));
		return imageResponse();
	};

	await generateOpenAIImage(model, { prompt: "paint" }, { apiKey: "test", fetch });
	await generateOpenAIImage(model, { prompt: "paint", inputImages: [INPUT_IMAGE] }, { apiKey: "test", fetch });

	expect(bodies).toHaveLength(2);
	for (const body of bodies) {
		expect(body.watermark).toBe(false);
		expect(body.seed).toBe(7);
		expect(body.model).toBe("sensenova-u1.6-lite");
		expect(body).not.toHaveProperty("n");
	}
	// Edit references stay authoritative over extraBody.
	expect(bodies[1]?.images).toEqual([{ image_url: `data:image/png;base64,${IMAGE_DATA}` }]);
});
