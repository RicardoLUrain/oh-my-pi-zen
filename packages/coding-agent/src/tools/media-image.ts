/** The image side of media generation: which image models can serve a request, and running it through them. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	type FetchImpl,
	type GeneratedImage,
	generateImage,
	ImageBatchError,
	type ImageContent,
	type ImageGenerationRequest,
	type ImageGenerationResult,
	isImageGenerationApi,
	type Model,
} from "@oh-my-pi/pi-ai";
import { MediaJobUnsettledError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { imageGenerationPolicy } from "@oh-my-pi/pi-catalog/compat/image-generation";
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { errorMessage, isEnoent, logger, parseImageMetadata, ptree, truncate, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { isAuthenticated, type ModelRegistry } from "../config/model-registry";
import { settings, type Settings } from "../config/settings";
import type { MediaContext } from "./media-context";
import { journalCompletion } from "../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../session/role-models";
import type { MediaFile } from "./media/types";
import { mediaDestination } from "./media-files";
import { withJobFollowUp } from "./media-job";
import { resolveReadPath, specialFileKind } from "./path-utils";
import { ToolError } from "./tool-errors";

const IMAGE_TIMEOUT = 3 * 60 * 1000;
const MAX_IMAGE_SIZE = 35 * 1024 * 1024;
/** 单条失败原因的字符上限：网关 HTML 错误页等原始响应体不应整段进入模型与 TUI。 */
const MAX_FAILURE_REASON_CHARS = 300;

function imageFailureReason(error: unknown): string {
	if (error instanceof MediaJobUnsettledError) return withJobFollowUp(error).message;
	return truncate(errorMessage(error).replace(/\s+/g, " ").trim(), MAX_FAILURE_REASON_CHARS).replace(/\.$/, "");
}

/** Aspect ratios an image request accepts. */
export const IMAGE_ASPECT_RATIOS = ["1:1", "3:4", "4:3", "9:16", "16:9", "3:2", "2:3"] as const;
/** Output sizes an image request accepts. */
export const IMAGE_SIZES = ["1024x1024", "1536x1024", "1024x1536"] as const;

/** One reference image: a local file, a URL, or base64 data with its type. */
export interface ImageInput {
	path?: string;
	url?: string;
	data?: string;
	mime_type?: string;
}

/** An image request as the model writes it. */
export interface ImageParams {
	subject: string;
	action?: string;
	scene?: string;
	composition?: string;
	lighting?: string;
	style?: string;
	text?: string;
	changes?: string[];
	aspect_ratio?: string;
	image_size?: string;
	images?: ImageInput[];
	model?: string;
	output_path?: string;
	count?: number;
	background?: ImageGenerationRequest["background"];
	quality?: ImageGenerationRequest["quality"];
	output_format?: string;
	call_id?: string;
}

interface ImageFailure {
	model: string;
	reason: string;
}

/** What an image request made. */
export interface ImageDetails {
	provider: string;
	model: string;
	imageCount: number;
	imagePaths: string[];
	files: MediaFile[];
	failures?: ImageFailure[];
	responseText?: string;
	usage?: ImageGenerationResult["usage"];
	adjustments?: string[];
}

/** An image request's tool content and structured details. */
export interface ImageOutcome {
	content: (ImageContent | { type: "text"; text: string })[];
	details: ImageDetails;
}

/** Assemble the final prompt text from a structured image request. */
export function assemblePrompt(params: ImageParams): string {
	const subject = [params.subject];
	if (params.action) subject.push(params.action);
	if (params.scene) subject.push(params.scene);
	const parts = [subject.join(", ")];
	if (params.composition) parts.push(params.composition);
	if (params.lighting) parts.push(params.lighting);
	if (params.style) parts.push(params.style);
	let result = `${parts.map(part => part.replace(/[.!,;:]+$/, "")).join(". ")}.`;
	if (params.text) result += `\n\nText: ${params.text}`;
	if (params.changes?.length) result += `\n\nChanges:\n${params.changes.map(change => `- ${change}`).join("\n")}`;
	return result;
}

async function loadImageFromPath(imagePath: string, cwd: string): Promise<{ data: string; mimeType: string }> {
	const resolved = await resolveReadPath(imagePath, cwd);
	try {
		const stat = await fs.stat(resolved);
		const kind = specialFileKind(stat);
		if (kind) throw new Error(`Cannot load '${imagePath}': it is a ${kind}, not a regular file or directory.`);
		if (stat.size > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const buffer = await Bun.file(resolved).bytes();
		if (buffer.length > MAX_IMAGE_SIZE) throw new Error(`Image file too large: ${imagePath}`);
		const mimeType = parseImageMetadata(buffer)?.mimeType;
		if (!mimeType) throw new Error(`Unsupported image type: ${imagePath}`);
		return { data: buffer.toBase64(), mimeType };
	} catch (error) {
		if (isEnoent(error)) throw new Error(`Image file not found: ${imagePath}`);
		throw error;
	}
}

async function fetchImageFromUrl(
	imageUrl: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<{ data: string; mimeType: string }> {
	const response = await fetchImpl(imageUrl, { signal });
	if (!response.ok) throw new Error(`Could not fetch image ${imageUrl}: HTTP ${response.status}`);
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_IMAGE_SIZE) throw new Error(`Image URL too large: ${imageUrl}`);
	const buffer = Buffer.from(await response.arrayBuffer());
	if (buffer.length > MAX_IMAGE_SIZE) throw new Error(`Image URL too large: ${imageUrl}`);
	const mimeType = parseImageMetadata(buffer)?.mimeType;
	if (!mimeType) throw new Error(`Unsupported image type: ${imageUrl}`);
	return { data: buffer.toBase64(), mimeType };
}

async function resolveInputImage(
	input: ImageInput,
	cwd: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<{ data: string; mimeType: string }> {
	const remote = input.url ?? (input.path && /^https?:\/\//i.test(input.path) ? input.path : undefined);
	if (remote) return fetchImageFromUrl(remote, fetchImpl, signal);
	if (input.path) return loadImageFromPath(input.path, cwd);
	if (!input.data) throw new Error("images entries must include either path or data.");
	const raw = input.data.trim();
	const dataUrl = raw.match(/^data:([^;]+);base64,(.+)$/);
	const data = dataUrl ? (dataUrl[2] ?? "") : raw;
	const mimeType = dataUrl?.[1] ?? input.mime_type;
	if (!mimeType) throw new Error("mime_type is required when providing raw base64 data.");
	if (!data) throw new Error("Image data is empty.");
	return { data, mimeType };
}

/**
 * Chat model that relays a hosted Responses image model's `image_generation`
 * call: the session model when it can carry the tool on the same provider,
 * otherwise the cheapest available carrier there.
 */
function resolveHostedImageCarrier(
	modelRegistry: ModelRegistry,
	selectedModel: Model,
	activeModel: Model | undefined,
): Model | undefined {
	if (activeModel?.provider === selectedModel.provider && activeModel.hostedImage) return activeModel;
	let carrier: Model | undefined;
	let carrierInput = Infinity;
	for (const model of modelRegistry.getAvailable()) {
		if (model.provider !== selectedModel.provider || !model.hostedImage) continue;
		const input = getEffectiveTokenCost(model.cost).input;
		if (!carrier || input < carrierInput) {
			carrier = model;
			carrierInput = input;
		}
	}
	return carrier;
}

/**
 * A configured image chain must not silently send references to the session provider.
 * Without one, try the session's image swap/carrier before built-in defaults.
 */
function defaultImageCandidates(chain: RoleChainCandidate[], sessionModel: Model | undefined, pool: Model[]): Model[] {
	if (chain.some(candidate => candidate.explicit || candidate.replaces))
		return chain.map(candidate => candidate.model);
	const sessionCandidates = sessionModel
		? [
				resolveConfiguredModelTarget(sessionModel.imageModel, sessionModel, pool),
				sessionModel.hostedImage ? sessionModel : undefined,
			]
		: [];
	const ordered = [...sessionCandidates, ...chain.map(candidate => candidate.model)];
	const seen = new Set<string>();
	return ordered.filter((model): model is Model => {
		if (!model) return false;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * Whether an image request can be served now, from the candidates one would try: `default` when a request
 * without a `model` finds one, `explicit` when only naming a model does, `undefined` when none is usable.
 */
export function imageAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): "default" | "explicit" | undefined {
	const offline = cfgOffline.get(settingsInstance);
	const usable = (model: Model): boolean => {
		if (offline && model.provider !== sessionModel?.provider) return false;
		if (!registry.hasConfiguredAuth(model)) return false;
		if (!isImageGenerationApi(model.api)) return false;
		if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return true;
		return model.hostedImage !== undefined || resolveHostedImageCarrier(registry, model, sessionModel) !== undefined;
	};
	const pool = roleCandidatePool("image", settingsInstance, registry);
	const defaults = defaultImageCandidates(resolveRoleChain("image", settingsInstance, pool), sessionModel, pool);
	if (defaults.some(usable)) return "default";
	return pool.some(usable) ? "explicit" : undefined;
}

/**
 * `image` at the requested `WIDTHxHEIGHT`: providers treat the size as a hint (gpt-image returns its native
 * sizes), so a different one is resampled to what was asked for.
 */
async function atRequestedSize(
	image: GeneratedImage,
	requested: string | undefined,
): Promise<{ image: GeneratedImage; resampled?: string }> {
	if (!requested) return { image };
	const [width, height] = requested.split("x").map(Number) as [number, number];
	if (!Number.isFinite(width) || !Number.isFinite(height)) return { image };
	const bytes = Buffer.from(image.data, "base64");
	const actual = await new Bun.Image(bytes).metadata();
	if (actual.width === width && actual.height === height) return { image: { ...image, size: requested } };
	const resized = new Bun.Image(bytes).resize(width, height);
	const jpeg = image.mimeType === "image/jpeg";
	const encoded = await (jpeg ? resized.jpeg({ quality: 92 }) : resized.png()).bytes();
	return {
		image: {
			...image,
			data: Buffer.from(encoded).toBase64(),
			mimeType: jpeg ? "image/jpeg" : "image/png",
			size: requested,
		},
		resampled: `${actual.width}x${actual.height} -> ${requested}`,
	};
}

const MIME_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif",
};
const FORMAT_MIME_TYPES: Record<string, string> = {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
};

type RasterFormat = "png" | "jpeg" | "webp";

function normalizeImageFormat(value: string | undefined): RasterFormat | undefined {
	if (!value) return undefined;
	const cleaned = value
		.trim()
		.toLowerCase()
		.replace(/^image\//, "")
		.replace(/^\./, "");
	if (cleaned === "jpg" || cleaned === "jpeg") return "jpeg";
	if (cleaned === "png" || cleaned === "webp") return cleaned;
	return undefined;
}

function outputPathFormat(outputPath: string | undefined): RasterFormat | undefined {
	if (!outputPath || /[\\/]$/.test(outputPath)) return undefined;
	const name = outputPath.split(/[\\/]/).pop() ?? "";
	const extension = name.match(/\.([a-z0-9]+)$/i)?.[1];
	return normalizeImageFormat(extension);
}

async function encodeGeneratedImage(image: GeneratedImage, format: RasterFormat): Promise<GeneratedImage> {
	const target = FORMAT_MIME_TYPES[format]!;
	if (image.mimeType === target) return image;
	const decoder = new Bun.Image(Buffer.from(image.data, "base64"));
	const encoded =
		format === "jpeg"
			? await decoder.jpeg({ quality: 92 }).bytes()
			: format === "webp"
				? await decoder.webp({ quality: 92 }).bytes()
				: await decoder.png().bytes();
	return { ...image, data: Buffer.from(encoded).toBase64(), mimeType: target };
}

interface ImageOutputOptions {
	outputPath?: string;
	cwd: string;
	outputFormat?: string;
	call?: string;
	failures: ImageFailure[];
	partial?: { error: Error; imageSlots: readonly number[] };
}

async function saveImages(
	generated: ImageGenerationResult,
	requestedSize: string | undefined,
	options: ImageOutputOptions,
	files: MediaFile[],
) {
	const format = normalizeImageFormat(options.outputFormat) ?? outputPathFormat(options.outputPath);
	const sizedImages = await Promise.all(generated.images.map(image => atRequestedSize(image, requestedSize)));
	const adjustments = sizedImages.filter(entry => entry.resampled).map(entry => `size: resampled ${entry.resampled}`);
	const result = {
		...generated,
		images: await Promise.all(
			sizedImages.map(async ({ image }) => (format ? encodeGeneratedImage(image, format) : image)),
		),
	};
	const destination = await mediaDestination(options.outputPath, options.cwd, options.call ?? "image");
	for (const [index, image] of result.images.entries()) {
		const slot = options.partial?.imageSlots[index] ?? index;
		const bytes = Buffer.from(image.data, "base64");
		const meta = parseImageMetadata(bytes);
		if (meta) image.mimeType = meta.mimeType;
		if (meta?.width && meta.height) image.size = `${meta.width}x${meta.height}`;
		// Parallel calls in a single eval cell share a call id and hence a temporary directory.
		const name = options.outputPath ? "image" : `image-${crypto.randomUUID()}`;
		// A provider can return more than one image in a slot. Only the first output can take the exact target path.
		const file = await destination(name, Math.max(index, slot), MIME_EXTENSIONS[image.mimeType] ?? ".png");
		await fs.mkdir(path.dirname(file), { recursive: true });
		await Bun.write(file, bytes);
		files.push({
			path: file,
			size: bytes.byteLength,
			contentType: image.mimeType,
			field: `images[${slot}]`,
			...(meta?.width && meta.height && { width: meta.width, height: meta.height }),
			...(image.quality && { quality: image.quality }),
		});
	}
	return { result, adjustments };
}

async function buildToolResult(
	model: Model,
	generated: ImageGenerationResult,
	requestedSize: string | undefined,
	options: ImageOutputOptions,
): Promise<ImageOutcome> {
	const files: MediaFile[] = [];
	const { partial } = options;
	if (partial) {
		// Save what was paid for, but never turn a partial batch into a successful tool call. A local
		// write failure must not hide a pending job's recovery instructions or previously saved paths.
		try {
			if (generated.images.length) await saveImages(generated, requestedSize, options, files);
		} catch (error) {
			partial.error.message += `\nCould not save all generated images: ${imageFailureReason(error)}`;
		}
		for (const [index, file] of files.entries()) {
			partial.error.message += `\nSaved image #${partial.imageSlots[index]! + 1}: ${file.path}`;
		}
		throw partial.error;
	}
	// Hosted backends may run a different model than the selected catalog entry; report what actually ran.
	const ranModel = generated.model ?? model.id;
	if (generated.images.length === 0) {
		throw new ToolError(
			`${model.provider}/${ranModel} returned no image.${generated.text ? `\n\n${generated.text}` : ""}`,
		);
	}
	const { result, adjustments } = await saveImages(generated, requestedSize, options, files);
	const imagePaths = files.map(file => file.path);
	const modelLine =
		ranModel === model.id ? `Model: ${ranModel}` : `Model: ${ranModel} (catalog entry ${model.provider}/${model.id})`;
	const lines = [`Provider: ${model.provider}`, modelLine, `Generated ${imagePaths.length} image(s):`];
	for (const [index, imagePath] of imagePaths.entries()) {
		const { size, quality } = result.images[index] ?? {};
		lines.push(`  ${imagePath} (${size ?? "size unreported"}, quality ${quality ?? "unreported"})`);
	}
	if (options.failures.length) {
		const earlier = options.failures.map(failure => `${failure.model} failed: ${failure.reason}`);
		lines.push(`Completed by ${model.provider}/${ranModel} after ${earlier.join("; ")}`);
	}
	if (result.text) lines.push("", result.text.trim());
	const images = result.images.map(({ data, mimeType }): ImageContent => ({ type: "image", data, mimeType }));
	return {
		content: [{ type: "text", text: lines.join("\n") }, ...images],
		details: {
			provider: model.provider,
			model: ranModel,
			imageCount: result.images.length,
			imagePaths,
			files,
			...(options.failures.length > 0 && { failures: options.failures }),
			responseText: result.text,
			usage: result.usage,
			...(adjustments.length > 0 && { adjustments }),
		},
	};
}

/** `model` with headers resolved through the registry at request time. */
function withRegistryHeaders(model: Model, registry: ModelRegistry): Model {
	return { ...model, resolveHeaders: (signal?: AbortSignal) => registry.resolveModelHeaders(model, signal) };
}

/** Generate or edit an image with the named model, or the first of the default candidates that delivers. */
export function generateImageMedia(
	params: ImageParams,
	ctx: MediaContext,
	signal: AbortSignal | undefined,
): Promise<ImageOutcome> {
	return untilAborted(signal, async () => {
		const sessionId = ctx.sessionManager.getSessionId();
		const requestSignal = ptree.combineSignals(signal, IMAGE_TIMEOUT);
		const effectiveSettings = ctx.settings ?? settings;
		const registry = ctx.modelRegistry;
		const pool = roleCandidatePool("image", effectiveSettings, registry);
		const failures: ImageFailure[] = [];
		let candidates: Model[];
		if (params.model) {
			const selected = resolveModelRoleValue(params.model, pool, { settings: effectiveSettings }).model;
			if (!selected) throw new Error(`Image model selector did not match an available image model: ${params.model}`);
			candidates = [selected];
		} else {
			const chain = resolveRoleChain("image", effectiveSettings, pool);
			const replaced = chain[0]?.replaces;
			if (replaced) failures.push({ model: replaced, reason: "Configured model unavailable" });
			candidates = defaultImageCandidates(chain, ctx.model, pool);
		}

		const errors: ProviderHttpError[] = [];
		const offline = cfgOffline.get(effectiveSettings);
		const activeProvider = ctx.model?.provider;
		const authenticated = async (model: Model) =>
			isAuthenticated(await registry.getApiKey(model, sessionId, { signal: requestSignal }));
		let inputImages: ImageGenerationRequest["inputImages"];
		for (const model of candidates) {
			const label = `${model.provider}/${model.id}`;
			if (offline && (!activeProvider || model.provider !== activeProvider)) {
				failures.push({ model: label, reason: "Offline provider restriction" });
				continue;
			}
			if (!isImageGenerationApi(model.api)) {
				logger.warn("Skipping unsupported image model API", {
					provider: model.provider,
					model: model.id,
					api: model.api,
				});
				failures.push({ model: label, reason: `Unsupported ${model.api}` });
				continue;
			}
			if (params.background === "transparent" && !imageGenerationPolicy(model).supportsBackground) {
				failures.push({ model: label, reason: "Model does not support transparent backgrounds" });
				continue;
			}
			if (!(await authenticated(model))) {
				failures.push({ model: label, reason: "Credentials unavailable" });
				continue;
			}

			let carrier: Model | undefined;
			if (model.api === "openai-responses" || model.api === "openai-codex-responses") {
				carrier = model.hostedImage ? model : resolveHostedImageCarrier(registry, model, ctx.model);
				if (!carrier) {
					failures.push({ model: label, reason: "Hosted chat carrier unavailable" });
					continue;
				}
				if (offline && carrier.provider !== activeProvider) {
					failures.push({ model: `${carrier.provider}/${carrier.id}`, reason: "Offline provider restriction" });
					continue;
				}
				if (!(await authenticated(carrier))) {
					failures.push({ model: label, reason: "Carrier credentials unavailable" });
					continue;
				}
			}

			if (!inputImages) {
				inputImages = [];
				for (const input of params.images ?? []) {
					inputImages.push(
						await resolveInputImage(input, ctx.sessionManager.getCwd(), ctx.fetch ?? fetch, requestSignal),
					);
				}
			}
			const request: ImageGenerationRequest = {
				prompt: assemblePrompt(params),
				inputImages,
				aspectRatio: params.aspect_ratio,
				imageSize: params.image_size,
				count: params.count ?? 1,
				background: params.background,
				quality: params.quality ?? "high",
			};
			// The tool result's `details.usage` is display-only: session totals never sum it, so the request is
			// journaled here. Usage only: the result already names the images. The context types its manager
			// read-only; the session manager behind it journals, a worker child's snapshot view is skipped.
			const journal = journalCompletion(ctx.sessionManager, {
				purpose: "image-gen",
				role: "image",
				usageOnly: true,
			});
			const started = performance.now();
			let result: ImageGenerationResult;
			let partial: ImageOutputOptions["partial"];
			try {
				result = await generateImage(withRegistryHeaders(model, registry), request, {
					apiKey: registry.resolver(carrier ?? model, sessionId),
					fetch: ctx.fetch ?? fetch,
					signal: requestSignal,
					carrier: carrier && withRegistryHeaders(carrier, registry),
					sessionId,
				});
			} catch (error) {
				const batch = error instanceof MediaJobUnsettledError ? error.cause : error;
				if (batch instanceof ImageBatchError) {
					const message = batch.describe(imageFailureReason);
					const failure = error instanceof MediaJobUnsettledError ? error : new ToolError(message);
					if (error instanceof MediaJobUnsettledError) error.message = message;
					if (!batch.partial) throw failure;
					partial = { error: failure, imageSlots: batch.imageSlots };
					result = batch.partial;
				} else {
					if (error instanceof MediaJobUnsettledError) throw withJobFollowUp(error);
					if (!(error instanceof ProviderHttpError) || requestSignal?.aborted) throw error;
					errors.push(error);
					failures.push({ model: label, reason: imageFailureReason(error) });
					continue;
				}
			}
			journal?.({
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: result.model ?? model.id,
				usage: result.usage,
				stopReason: partial ? "error" : "stop",
				errorMessage: partial?.error.message,
				timestamp: Date.now(),
				duration: Math.round(performance.now() - started),
			});
			if (!partial && result.images.length > 0 && result.images.length !== request.count) {
				throw new ToolError(`Expected ${request.count} image(s); received ${result.images.length}`);
			}
			return buildToolResult(model, result, params.image_size, {
				outputPath: params.output_path,
				cwd: ctx.sessionManager.getCwd(),
				outputFormat: params.output_format,
				call: params.call_id,
				failures,
				partial,
			});
		}

		const reasons = failures.map(failure => `${failure.model}: ${failure.reason}`);
		throw new AggregateError(errors, `Image generation exhausted the resolved image chain. ${reasons.join("; ")}`);
	});
}
