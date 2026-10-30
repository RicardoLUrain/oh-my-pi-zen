import type { Api, FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import type { ApiKey } from "../auth-retry";

export interface ImageInput {
	data: string;
	mimeType: string;
}

export interface ImageGenerationRequest {
	prompt: string;
	inputImages?: ImageInput[];
	aspectRatio?: string;
	imageSize?: string;
	count?: number;
	background?: "transparent" | "opaque" | "auto";
	quality?: "low" | "medium" | "high";
}

export interface GeneratedImage {
	data: string;
	mimeType: string;
	/** Output dimensions (`WIDTHxHEIGHT`) the provider reports for this image, which may differ from the request. */
	size?: string;
	/** Rendering quality the provider reports for this image. */
	quality?: string;
}

export interface ImageGenerationResult {
	images: GeneratedImage[];
	text?: string;
	usage: Usage;
	/**
	 * Image model the provider reports having run. Hosted backends may substitute their own model for the
	 * selected catalog entry (the ChatGPT/Codex backend does), so callers should prefer this over the catalog id.
	 */
	model?: string;
}

/** A non-retryable batch. `partial` includes usage from every reply, even a reply with no image. */
export class ImageBatchError extends Error {
	constructor(
		readonly requested: number,
		readonly partial: ImageGenerationResult | undefined,
		/** Zero-based request index for each image in `partial.images`. */
		readonly imageSlots: readonly number[],
		readonly failures: readonly { index: number; error: Error }[],
	) {
		super();
		this.name = "ImageBatchError";
		this.message = this.describe(error => error.message);
	}

	/** Callers can bound provider diagnostics and add follow-up instructions to each pending job. */
	describe(reason: (error: Error) => string): string {
		const generated = this.imageSlots.map(index => `#${index + 1}`).join(", ");
		const failures = this.failures.map(({ index, error }) => `Image #${index + 1}: ${reason(error)}`);
		return [
			`Image batch incomplete: generated ${this.imageSlots.length} of ${this.requested} image(s)${generated ? ` (${generated})` : ""}.`,
			"Do not retry the whole batch; completed or pending images may be billed twice.",
			...failures,
		].join("\n");
	}
}

export interface ImageGenerationOptions {
	apiKey: ApiKey;
	fetch?: FetchImpl;
	signal?: AbortSignal;
	/** Chat model that carries a Responses `image_generation` tool call. */
	carrier?: Model<Api>;
	/** Stable provider session id, used by the Codex Responses carrier. */
	sessionId?: string;
}
