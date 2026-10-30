import { imageGenerationPolicy } from "@oh-my-pi/pi-catalog/compat/image-generation";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import { resolveXaiBaseUrl } from "../providers/xai-base-url";
import {
	decodeImageResponse,
	imageBaseUrl,
	postImageRequest,
	resolveOpenAIImageSize,
	toDataUrl,
	validateImageInput,
} from "./shared";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult, ImageInput } from "./types";

export const XAI_MAX_EDIT_IMAGES = 3;
export const STENCIL_MAX_EDIT_IMAGES = 5;

/** Resolution-based endpoints need an aspect ratio even when only pixel dimensions were requested. */
function sizeAspectRatio(imageSize?: string): string {
	const dimensions = imageSize?.match(/^([1-9]\d*)x([1-9]\d*)$/);
	if (!dimensions) return "1:1";
	const width = Number(dimensions[1]);
	const height = Number(dimensions[2]);
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) return "1:1";
	let divisor = width;
	let remainder = height;
	while (remainder) [divisor, remainder] = [remainder, divisor % remainder];
	return `${width / divisor}:${height / divisor}`;
}

export function resolveXAIResolution(imageSize?: string): "1k" | "2k" {
	return !imageSize || imageSize === "1024x1024" ? "1k" : "2k";
}

function multipartEdit(body: Record<string, unknown>, inputImages: ImageInput[]): FormData {
	const form = new FormData();
	for (const [key, value] of Object.entries(body)) {
		// Multipart carries scalars only; nested `extraBody` values stay on the JSON routes.
		if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			form.set(key, String(value));
		}
	}
	// Repeating the scalar `image` field is a duplicate parameter on OpenAI.
	const imageField = inputImages.length === 1 ? "image" : "image[]";
	for (const image of inputImages) {
		validateImageInput(image);
		form.append(imageField, new File([Buffer.from(image.data, "base64")], "image", { type: image.mimeType }));
	}
	return form;
}

export async function generateOpenAIImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const fetchImpl = options.fetch ?? fetch;
	// Direct SDK callers may pass a model without the adapter's API set.
	const policy = imageGenerationPolicy(model.api === "openai-images" ? model : { ...model, api: "openai-images" });
	if (request.background === "transparent" && !policy.supportsBackground)
		throw new AIError.ValidationError(
			`Image model ${model.provider}/${model.id} does not support transparent backgrounds`,
		);
	const inputImages = request.inputImages ?? [];
	if (policy.maxReferences !== undefined && inputImages.length > policy.maxReferences) {
		throw new AIError.ValidationError(
			`${model.provider} image edits accept up to ${policy.maxReferences} reference images; got ${inputImages.length}`,
		);
	}
	const baseUrl = imageBaseUrl(model);
	const route = inputImages.length ? "/images/edits" : "/images/generations";
	// Only the xAI wire resolves XAI_BASE_URL per bearer, never a Cloud request with the same geometry.
	const url =
		policy.editEncoding === "xai"
			? (bearer: string) =>
					`${resolveXaiBaseUrl(model.providerType ?? model.provider, baseUrl, bearer) ?? baseUrl}${route}`
			: `${baseUrl}${route}`;
	const quality = request.quality ? policy.quality[request.quality] : policy.defaultQuality;
	// Provider-specific body params (e.g. `watermark: false` for SenseNova) ride the
	// same `compat.extraBody` knob chat transports honor.
	// Hand-built models may carry no resolved compat.
	const extraBody = (model as Model<"openai-images">).compat?.extraBody;
	const body: Record<string, unknown> = {
		model: model.requestModelId ?? model.id,
		prompt: request.prompt,
		...(policy.responseFormat ? { response_format: "b64_json" } : {}),
		...(policy.supportsBackground ? { background: request.background ?? "auto" } : {}),
		...(quality ? { quality } : {}),
		...(policy.outputFormat ? { output_format: policy.outputFormat } : {}),
	};
	if (policy.geometry === "explicit") {
		// Each fal model accepts a different set of controls. Never infer either from the other.
		if (request.aspectRatio !== undefined) body.aspect_ratio = request.aspectRatio;
		if (request.imageSize !== undefined) body.size = request.imageSize;
	} else if (policy.geometry === "resolution") {
		body.aspect_ratio = request.aspectRatio ?? sizeAspectRatio(request.imageSize);
		body.resolution = resolveXAIResolution(request.imageSize);
	} else {
		const size = resolveOpenAIImageSize(request.aspectRatio, request.imageSize);
		if (size) body.size = size;
	}
	if (extraBody) Object.assign(body, extraBody);
	// Batches already fan out into single-image jobs. Never multiply them by an extraBody count.
	body.n = policy.sendCount ? 1 : undefined;
	let payload: Record<string, unknown> | FormData = body;
	let editFallbackUrl: string | undefined;
	if (inputImages.length) {
		if (policy.editEncoding === "multipart") {
			payload = multipartEdit(body, inputImages);
		} else if (policy.editEncoding === "xai") {
			const references = inputImages.map(image => ({ type: "image_url", url: toDataUrl(image) }));
			if (references.length === 1) body.image = references[0];
			else body.images = references;
		} else {
			body.images = inputImages.map(image => ({ image_url: toDataUrl(image) }));
			if (policy.generationFallback) editFallbackUrl = `${baseUrl}/images/generations`;
		}
	}
	const response = await postImageRequest({
		model,
		url,
		editFallbackUrl,
		body: payload,
		apiKey: options.apiKey,
		fetch: fetchImpl,
		signal: options.signal,
		sessionId: options.sessionId,
	});
	return decodeImageResponse(response, fetchImpl, options.signal);
}
