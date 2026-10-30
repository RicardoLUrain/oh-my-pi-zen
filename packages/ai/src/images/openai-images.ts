import { imageGenerationPolicy } from "@oh-my-pi/pi-catalog/compat/image-generation";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import * as AIError from "../error";
import { resolveXaiBaseUrl } from "../providers/xai-base-url";
import {
	decodeImageResponse,
	imageBaseUrl,
	postJson,
	postMultipart,
	resolveOpenAIImageSize,
	toDataUrl,
	validateImageInput,
} from "./shared";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export const XAI_MAX_EDIT_IMAGES = 3;
export const STENCIL_MAX_EDIT_IMAGES = 5;

/** Aspect ratios of the non-square sizes; a square reply would be stretched to them. */
const SIZE_ASPECT_RATIOS: Record<string, string> = { "1536x1024": "3:2", "1024x1536": "2:3" };

export function resolveXAIResolution(imageSize?: string): "1k" | "2k" {
	return !imageSize || imageSize === "1024x1024" ? "1k" : "2k";
}

export async function generateOpenAIImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const fetchImpl = options.fetch ?? fetch;
	const policy = imageGenerationPolicy(model);
	if (request.background === "transparent" && !policy.supportsBackground)
		throw new AIError.ValidationError(
			`Image model ${model.provider}/${model.id} does not support transparent backgrounds`,
		);
	const size = resolveOpenAIImageSize(request.aspectRatio, request.imageSize);
	const inputImages = request.inputImages ?? [];
	if (policy.maxReferences !== undefined && inputImages.length > policy.maxReferences) {
		throw new AIError.ValidationError(
			`${model.provider} image edits accept up to ${policy.maxReferences} reference images; got ${inputImages.length}`,
		);
	}
	const baseUrl = imageBaseUrl(model);
	const endpoint = (route: string) =>
		policy.geometry === "resolution"
			? (bearer: string) => `${resolveXaiBaseUrl(model.provider, baseUrl, bearer) ?? baseUrl}${route}`
			: `${baseUrl}${route}`;
	const quality = request.quality ? policy.quality[request.quality] : policy.defaultQuality;
	const isStencil = model.provider === STENCIL_PROVIDER;
	// Provider-specific body params (e.g. `watermark: false` for SenseNova) ride the
	// same `compat.extraBody` knob chat transports honor.
	// Hand-built models may carry no resolved compat.
	const extraBody = (model as Model<"openai-images">).compat?.extraBody;
	const sizeAspectRatio = isStencil && request.imageSize ? SIZE_ASPECT_RATIOS[request.imageSize] : undefined;
	const body = {
		model: model.requestModelId ?? model.id,
		prompt: request.prompt,
		...(policy.responseFormat ? { response_format: "b64_json" } : {}),
		...(policy.geometry === "resolution"
			? {
					aspect_ratio: request.aspectRatio ?? sizeAspectRatio ?? "1:1",
					resolution: resolveXAIResolution(request.imageSize),
				}
			: size
				? { size }
				: {}),
		...(policy.supportsBackground ? { background: request.background ?? "auto" } : {}),
		...(quality ? { quality } : {}),
		...(policy.outputFormat ? { output_format: policy.outputFormat } : {}),
		...extraBody,
	};
	let response: unknown;
	if (inputImages.length && policy.editEncoding === "multipart") {
		const form = new FormData();
		for (const [key, value] of Object.entries(body)) {
			// Multipart carries scalars only; nested `extraBody` values stay on the JSON routes.
			if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
				form.set(key, String(value));
			}
		}
		const imageField = inputImages.length === 1 ? "image" : "image[]";
		for (const image of inputImages) {
			validateImageInput(image);
			form.append(imageField, new File([Buffer.from(image.data, "base64")], "image", { type: image.mimeType }));
		}
		response = await postMultipart({
			model,
			url: endpoint("/images/edits"),
			body: form,
			apiKey: options.apiKey,
			fetch: fetchImpl,
			signal: options.signal,
		});
	} else {
		const references = inputImages.map(image => ({ image_url: toDataUrl(image) }));
		const edit =
			policy.editEncoding === "xai"
				? references.length === 1
					? { image: { type: "image_url", url: references[0]!.image_url } }
					: { images: references.map(image => ({ type: "image_url", url: image.image_url })) }
				: { images: references };
		response = await postJson({
			model,
			url: endpoint(inputImages.length ? "/images/edits" : "/images/generations"),
			body: { ...body, ...(inputImages.length ? edit : {}) },
			apiKey: options.apiKey,
			fetch: fetchImpl,
			signal: options.signal,
			sessionId: options.sessionId,
		});
	}
	return decodeImageResponse(response, fetchImpl, options.signal);
}
