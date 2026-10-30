import { toError } from "@oh-my-pi/pi-utils";
import { MediaJobUnsettledError, ProviderHttpError } from "../error/classes";
import { ImageBatchError, type ImageGenerationResult } from "./types";

/** Settle parallel single-image requests before exposing a batch or starting failover. */
export async function generateImageBatch(
	count: number,
	generate: () => Promise<ImageGenerationResult>,
): Promise<ImageGenerationResult> {
	const settled = await Promise.allSettled(Array.from({ length: count }, generate));
	const results: ImageGenerationResult[] = [];
	const failures: { index: number; error: Error }[] = [];
	for (const [index, result] of settled.entries()) {
		if (result.status === "rejected") {
			failures.push({ index, error: toError(result.reason) });
		} else {
			results.push(result.value);
			if (!result.value.images.length) {
				failures.push({ index, error: new Error(result.value.text || "Provider returned no image") });
			}
		}
	}
	if (!failures.length) return mergeResults(results);

	// Only a batch of ordinary HTTP failures can safely advance to another model.
	const pending = failures.find(({ error }) => error instanceof MediaJobUnsettledError)?.error;
	if (!results.length && !pending) {
		throw (failures.find(({ error }) => !(error instanceof ProviderHttpError)) ?? failures[0]!).error;
	}
	const imageSlots = settled.flatMap((result, index) =>
		result.status === "fulfilled" ? result.value.images.map(() => index) : [],
	);
	const batch = new ImageBatchError(count, results.length ? mergeResults(results) : undefined, imageSlots, failures);
	if (pending instanceof MediaJobUnsettledError) {
		throw new MediaJobUnsettledError(batch.message, pending.status, pending.jobId, {
			headers: pending.headers,
			code: pending.code,
			cause: batch,
		});
	}
	throw batch;
}

function mergeResults(results: ImageGenerationResult[]): ImageGenerationResult {
	const first = results[0]!;
	if (results.length === 1) return first;
	const usage = { ...first.usage, cost: { ...first.usage.cost } };
	for (let i = 1; i < results.length; i++) {
		const result = results[i]!;
		usage.input += result.usage.input;
		usage.output += result.usage.output;
		usage.cacheRead += result.usage.cacheRead;
		usage.cacheWrite += result.usage.cacheWrite;
		usage.totalTokens += result.usage.totalTokens;
		usage.cost.input += result.usage.cost.input;
		usage.cost.output += result.usage.cost.output;
		usage.cost.cacheRead += result.usage.cost.cacheRead;
		usage.cost.cacheWrite += result.usage.cost.cacheWrite;
		usage.cost.total += result.usage.cost.total;
	}
	return {
		images: results.flatMap(result => result.images),
		usage,
		model: first.model,
		text:
			results
				.map(result => result.text)
				.filter(Boolean)
				.join("\n") || undefined,
	};
}
