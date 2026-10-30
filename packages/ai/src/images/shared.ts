import type { FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import {
	base64ImageDataFailureReason,
	isRecord,
	parseImageMetadata,
	tryParseJson,
	USER_AGENT,
} from "@oh-my-pi/pi-utils";
import { type ApiKey, isAuthRetryableError, withAuth } from "../auth-retry";
import * as AIError from "../error";
import type { ImageContent } from "../types";
import { mediaRequestError, mediaRequestHeaders } from "../utils/media-request";
import type { GeneratedImage, ImageInput } from "./types";

export class ImageApiError extends AIError.ProviderHttpError {
	override readonly name = "ImageApiError";
}

export function emptyUsage(input = 0, output = 0, cost = 0): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

export function usageFromWire(value: unknown): Usage {
	if (value === null || typeof value !== "object") return emptyUsage();
	const usage = value as Record<string, unknown>;
	const number = (key: string): number => (typeof usage[key] === "number" ? usage[key] : 0);
	return emptyUsage(
		number("input_tokens") || number("prompt_tokens"),
		number("output_tokens") || number("completion_tokens"),
		number("cost"),
	);
}

export function imageBaseUrl(model: Model): string {
	if (!model.baseUrl) throw new AIError.ValidationError(`Image model ${model.provider}/${model.id} has no base URL`);
	return model.baseUrl.replace(/\/+$/, "");
}

function imageErrorDetails(text: string) {
	const body = tryParseJson(text);
	const { detail, code } = AIError.OpenAIHttpError.parseEnvelope(body, text);
	return { message: isRecord(body) && typeof body.detail === "string" ? body.detail : (detail ?? text), code };
}

export function errorMessage(rawText: string): string {
	return imageErrorDetails(rawText).message;
}

async function parseImageApiResponse(model: Model, response: Response): Promise<unknown> {
	const text = await response.text();
	if (!response.ok) {
		const { message, code } = imageErrorDetails(text);
		throw mediaRequestError(
			model,
			new ImageApiError(
				`${model.provider}/${model.id} image request failed (${response.status}): ${message}`,
				response.status,
				{ headers: response.headers, code },
			),
			text,
		);
	}
	try {
		return JSON.parse(text) as unknown;
	} catch (cause) {
		throw new AIError.ProviderResponseError("Image API returned malformed JSON", {
			provider: model.provider,
			kind: "envelope",
			cause,
		});
	}
}

/** Request URL, or a builder for routes that depend on the bearer (xAI's `XAI_BASE_URL` rule). */
type ImageRequestUrl = string | ((bearer: string) => string);

function isMissingImageRoute(error: unknown): boolean {
	// A model/resource 404 or an unsettled job isn't a missing /edits route.
	return (
		error instanceof ImageApiError &&
		error.status === 404 &&
		(!error.code ||
			error.code === "not_found" ||
			error.code === "route_not_found" ||
			error.code === "endpoint_not_found")
	);
}

export async function postImageRequest(options: {
	model: Model;
	url: ImageRequestUrl;
	/** Only JSON edit relays that accept identical references on /generations. */
	editFallbackUrl?: string;
	body: Record<string, unknown> | FormData;
	apiKey: ApiKey;
	fetch: FetchImpl;
	signal?: AbortSignal;
	sessionId?: string;
}): Promise<unknown> {
	const body = options.body instanceof FormData ? options.body : JSON.stringify(options.body);
	return withAuth(
		options.apiKey,
		async key => {
			const url = typeof options.url === "string" ? options.url : options.url(key);
			const init: RequestInit = {
				method: "POST",
				headers: {
					...(await mediaRequestHeaders(options.model, options.sessionId, options.signal)),
					Authorization: `Bearer ${key}`,
					...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
					"User-Agent": USER_AGENT,
				},
				body,
				signal: options.signal,
			};
			const response = await options.fetch(url, init);
			try {
				return await parseImageApiResponse(options.model, response);
			} catch (error) {
				if (!options.editFallbackUrl || !isMissingImageRoute(error)) throw error;
				// The fallback must use the same bearer, headers and full edit payload, never a text-only request.
				return parseImageApiResponse(options.model, await options.fetch(options.editFallbackUrl, init));
			}
		},
		{
			signal: options.signal,
			isAuthError: error => !(error instanceof AIError.MediaJobUnsettledError) && isAuthRetryableError(error),
		},
	);
}

/** Prefer actual dimensions to the provider's report, reading only the header of base64 payloads. */
export function generatedImage(
	data: string | Uint8Array,
	{ mimeType, size, quality }: { mimeType?: unknown; size?: unknown; quality?: unknown },
): GeneratedImage {
	const metadata = parseImageMetadata(typeof data === "string" ? Buffer.from(data.slice(0, 512), "base64") : data);
	const image: GeneratedImage = {
		data: typeof data === "string" ? data : data.toBase64(),
		mimeType: typeof mimeType === "string" ? mimeType : (metadata?.mimeType ?? "image/png"),
	};
	if (metadata?.width && metadata.height) image.size = `${metadata.width}x${metadata.height}`;
	else if (typeof size === "string") image.size = size;
	if (typeof quality === "string") image.quality = quality;
	return image;
}

async function imageFromUrl(
	url: string,
	fetch: FetchImpl,
	signal: AbortSignal | undefined,
	size: unknown,
	quality: unknown,
): Promise<GeneratedImage> {
	const response = await fetch(url, { signal });
	if (!response.ok) {
		const text = await response.text();
		throw new ImageApiError(`Image download failed (${response.status}): ${text}`, response.status, {
			headers: response.headers,
		});
	}
	const mimeType = response.headers.get("content-type")?.split(";")[0];
	if (!mimeType?.startsWith("image/")) {
		throw new AIError.ProviderResponseError(`Image URL returned unsupported content type: ${mimeType ?? "missing"}`, {
			kind: "envelope",
		});
	}
	return generatedImage(await response.bytes(), { mimeType, size, quality });
}

export async function decodeImageResponse(
	value: unknown,
	fetch: FetchImpl,
	signal?: AbortSignal,
): Promise<{ images: GeneratedImage[]; usage: Usage }> {
	if (!isRecord(value)) {
		throw new AIError.ProviderResponseError("Image API returned a malformed response", { kind: "envelope" });
	}
	if (!Array.isArray(value.data)) {
		throw new AIError.ProviderResponseError("Image API response is missing data", { kind: "envelope" });
	}
	const images: GeneratedImage[] = [];
	for (const image of value.data) {
		if (!isRecord(image)) continue;
		const size = image.size ?? value.size;
		const quality = image.quality ?? value.quality;
		if (typeof image.b64_json === "string" && image.b64_json.length > 0) {
			// OpenRouter names the type `media_type`; xAI and Stencil Cloud name it `mime_type`.
			const mimeType = image.media_type ?? image.mime_type;
			images.push(generatedImage(image.b64_json, { mimeType, size, quality }));
		} else if (typeof image.url === "string" && image.url.length > 0) {
			images.push(await imageFromUrl(image.url, fetch, signal, size, quality));
		}
	}
	return { images, usage: usageFromWire(value.usage) };
}

/**
 * Validate provider-bound image input without changing it. Accepts non-empty standard base64
 * with canonical trailing bits and optional padding, and case-insensitive image MIME syntax
 * (RFC 6838 restricted names). Does not sniff the MIME type, decode image pixels, or enforce
 * provider-specific format support; data-URL transports additionally go through `toDataUrl`.
 *
 * @throws {AIError.ValidationError} If the base64 data or image MIME type is invalid.
 */
export function validateImageInput(image: ImageInput): void {
	if (!isRecord(image) || typeof image.data !== "string") {
		throw new AIError.ValidationError("invalid base64 image data");
	}
	const reason = base64ImageDataFailureReason(image.data);
	if (reason) throw new AIError.ValidationError(reason);
	if (!isImageMimeType(image.mimeType)) throw new AIError.ValidationError("invalid image MIME type");
}

/**
 * Encode validated image input as a base64 data URL.
 *
 * @throws {AIError.ValidationError} If the input is invalid or its MIME type cannot survive a data URL.
 */
export function toDataUrl(image: ImageInput): string {
	validateImageInput(image);
	if (!isDataUrlMimeType(image.mimeType)) {
		throw new AIError.ValidationError("image MIME type containing '#' cannot be sent as a data URL");
	}
	return `data:${image.mimeType};base64,${image.data}`;
}

// RFC 6838 restricted-name.
const IMAGE_MIME_TYPE = /^image\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/i;
const IMAGE_DETAILS: Record<string, true> = {
	auto: true,
	low: true,
	high: true,
	original: true,
};

function isImageMimeType(value: unknown): value is string {
	return typeof value === "string" && IMAGE_MIME_TYPE.test(value);
}

/**
 * Whether a MIME type survives a data URL intact: a raw `#` starts a URL fragment and
 * data-URL consumers leave a `%23` escape undecoded, so no data-URL transport preserves it.
 */
export function isDataUrlMimeType(mimeType: string): boolean {
	return !mimeType.includes("#");
}

function isEmbeddedImageShape(image: unknown): image is ImageContent {
	return (
		isRecord(image) &&
		image.type === "image" &&
		typeof image.data === "string" &&
		isImageMimeType(image.mimeType) &&
		isDataUrlMimeType(image.mimeType) &&
		(image.detail === undefined || (typeof image.detail === "string" && Object.hasOwn(IMAGE_DETAILS, image.detail)))
	);
}

/** Whether a value is an embedded image with valid base64 data, MIME type, and detail. */
export function isEmbeddedImageContent(image: unknown): image is ImageContent {
	return isEmbeddedImageShape(image) && base64ImageDataFailureReason(image.data) === undefined;
}

/** Convert one validated embedded image to a lowercase-MIME inline data URL. */
export function embeddedImageDataUrl(image: unknown): string {
	if (!isEmbeddedImageShape(image)) {
		throw new AIError.ValidationError("Judgment images must contain non-empty base64 data and an image MIME type");
	}
	return toDataUrl({ data: image.data, mimeType: image.mimeType.toLowerCase() });
}

export function resolveOpenAIImageSize(aspectRatio?: string, imageSize?: string): string | undefined {
	if (imageSize) return imageSize;
	switch (aspectRatio) {
		case "1:1":
			return "1024x1024";
		case "2:3":
		case "3:4":
		case "9:16":
			return "1024x1536";
		case "3:2":
		case "4:3":
		case "16:9":
			return "1536x1024";
		default:
			return undefined;
	}
}

export const PROVIDER_IMAGE_OMISSION_TEXT = "[image omitted: provider image limit]";
const COUNTED_IMAGE_OMISSION_RE = /^\[(\d+) images? omitted: provider image limit\]$/;

export function formatProviderImageOmission(count: number): string {
	return `[${count} image${count === 1 ? "" : "s"} omitted: provider image limit]`;
}

export function parseProviderImageOmission(text: string): number | undefined {
	const match = COUNTED_IMAGE_OMISSION_RE.exec(text);
	if (!match) return undefined;
	const count = Number(match[1]);
	return Number.isSafeInteger(count) && count > 0 ? count : undefined;
}
