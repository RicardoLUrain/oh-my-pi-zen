import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { applySessionHeader } from "@oh-my-pi/pi-ai/providers/inference-headers";
import { asRecord, readSseJson } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, settings } from "../../../config/settings";
import { cfgProvidersOpenaiExternalWebAccess } from "../../../session/settings";
import {
	type SearchCitation,
	SearchProviderError,
	type SearchResponse,
	type SearchSource,
	type SearchUsage,
} from "../types";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../query";
import { clampNumResults } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { searchReasoningEffort, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 100;

function getSearchQuery(params: SearchParams): { query: string; sites: string[] } {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	return {
		query: parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query,
		sites: parsed.sites,
	};
}

function acceptsNamedToolChoice(model: Model<Api>): boolean {
	const compat = model.compat;
	return !(compat && "supportsNamedToolChoice" in compat && compat.supportsNamedToolChoice === false);
}

function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const { query, sites } = getSearchQuery(params);
	const tool: Record<string, unknown> = { type: "web_search" };
	// Sent only when off, since live access is OpenAI's default. One-shot
	// callers that run before settings load keep that default.
	if (isSettingsInitialized() && !cfgProvidersOpenaiExternalWebAccess.get(settings)) {
		tool.external_web_access = false;
	}
	if (sites.length > 0) {
		const allowedDomains = [...new Set(sites.map(site => site.split("/", 1)[0]).filter(Boolean))];
		if (allowedDomains.length > 0) tool.filters = { allowed_domains: allowedDomains };
	}

	const body: Record<string, unknown> = {
		model: params.model.requestModelId ?? params.model.id,
		instructions: params.systemPrompt,
		input: query,
		tools: [tool],
		tool_choice: acceptsNamedToolChoice(params.model) ? { type: "web_search" } : "required",
		include: ["web_search_call.action.sources"],
		store: false,
		stream: true,
	};
	// Effort follows the web role's level; `mode` is the catalog pro alias. The
	// fields are independent, and undefined members drop out of the JSON body.
	const effort = searchReasoningEffort(params.model, params.thinkingLevel);
	const mode = params.model.reasoningMode;
	if (effort !== undefined || mode) body.reasoning = { effort, mode };
	if (params.maxOutputTokens !== undefined) body.max_output_tokens = params.maxOutputTokens;
	return body;
}

function responsesEndpoint(baseUrl: string): string {
	return `${baseUrl.replace(/\/+$/, "")}/responses`;
}

/**
 * Structured fields from an OpenAI error body. The free-form `message` is
 * dropped because OpenAI echoes (masked) API keys in 401 messages.
 */
function errorDetail(rawError: unknown): string {
	const error = asRecord(rawError);
	if (!error) return "";
	const fields = (["type", "code", "param"] as const).flatMap(field => {
		const value = error[field];
		return typeof value === "string" && value.trim() ? [`${field}=${value.trim()}`] : [];
	});
	return fields.length > 0 ? `: ${fields.join(", ")}` : "";
}

function httpError(status: number, error: unknown): SearchProviderError {
	const messages: Record<number, string> = {
		400: "OpenAI Responses API rejected the request (400)",
		401: "OpenAI API key was rejected (401)",
		402: "OpenAI API billing limit reached (402)",
		403: "OpenAI API request forbidden (403)",
		429: "OpenAI API rate limit reached (429)",
	};
	const base = messages[status] ?? `OpenAI Responses API request failed (${status})`;
	return new SearchProviderError("openai", `${base}${errorDetail(error)}`, status);
}

/** Only a pre-execution schema refusal is safe to replay on this billed endpoint. */
function rejectsStream(status: number, body: Record<string, unknown> | null): boolean {
	if ((status !== 400 && status !== 422) || !body) return false;
	if (
		body.object === "response" ||
		body.id ||
		body.response ||
		body.output ||
		body.usage ||
		typeof body.status === "string"
	)
		return false;
	if (status === 422 && Array.isArray(body.detail) && body.detail.length === 1) {
		const issue = asRecord(body.detail[0]);
		const path = issue?.loc;
		return (
			issue?.type === "extra_forbidden" &&
			Array.isArray(path) &&
			path.length === 2 &&
			path[0] === "body" &&
			path[1] === "stream"
		);
	}
	const error = asRecord(body.error);
	if (!error || (error.param != null && error.param !== "stream")) return false;
	const code = error.code ?? error.type;
	const unsupported =
		code === "unsupported_parameter" || code === "unknown_parameter" || code === "unrecognized_parameter";
	if (unsupported && error.param === "stream") return true;
	if (!unsupported && code != null && code !== "invalid_request_error" && code !== "invalid_request_body")
		return false;
	const message = typeof error.message === "string" ? error.message.trim() : "";
	return (
		/^(?:unsupported|unknown|unrecognized|unexpected) (?:request )?(?:parameter|argument|field)(?: supplied)?[: ]+['"`]?stream['"`]?(?:[,: ]|\.$|$)/i.test(
			message,
		) ||
		/^(?:the )?(?:parameter )?['"`]?stream(?:ing)?['"`]?(?: parameter)? (?:is )?(?:not supported|unsupported)(?: (?:by|for|with|on) this (?:model|endpoint))?[.!]?$/i.test(
			message,
		) ||
		/^this (?:model|endpoint) does not support streaming[.!]?$/i.test(message)
	);
}

interface StreamOutput {
	created?: Record<string, unknown> | null;
	searchCompleted?: boolean;
	items: Record<string, unknown>[];
	deltas: string[];
}

async function parseResponse(
	response: Response,
	signal: AbortSignal,
	modelId: string,
	resultLimit: number,
): Promise<SearchResponse> {
	if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			throw new SearchProviderError("openai", "OpenAI Responses API returned invalid JSON", 502);
		}
		return readResponse(payload, modelId, resultLimit);
	}
	if (!response.body) {
		throw new SearchProviderError("openai", "OpenAI Responses API returned an empty stream", 502);
	}
	const stream: StreamOutput = { items: [], deltas: [] };
	try {
		for await (const payload of readSseJson<unknown>(response.body, signal)) {
			const event = asRecord(payload);
			if (!event) {
				throw new SearchProviderError("openai", "OpenAI Responses API returned an invalid stream event", 502);
			}
			if (
				event.error ||
				event.type === "error" ||
				event.type === "response.failed" ||
				event.type === "response.incomplete" ||
				event.type === "response.cancelled" ||
				event.type === "response.web_search_call.failed"
			) {
				const error = asRecord(event.response)?.error ?? event.error ?? event;
				throw new SearchProviderError("openai", `OpenAI Responses API stream failed${errorDetail(error)}`, 502);
			}
			if (event.type === "response.created") {
				stream.created = asRecord(event.response);
			} else if (event.type === "response.web_search_call.completed") {
				stream.searchCompleted = true;
			} else if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
				stream.deltas.push(event.delta);
			} else if (event.type === "response.output_item.done") {
				const item = asRecord(event.item);
				if (item?.type === "web_search_call" || item?.type === "message") stream.items.push(item);
			} else if (event.type === "response.completed" || event.type === "response.done") {
				return readResponse(event.response, modelId, resultLimit, stream);
			}
		}
	} catch (error) {
		if (error instanceof SyntaxError) {
			throw new SearchProviderError("openai", "OpenAI Responses API returned invalid JSON in stream", 502);
		}
		throw error;
	}
	throw new SearchProviderError("openai", "OpenAI Responses API stream ended without a completed response", 502);
}

function readResponse(payload: unknown, modelId: string, resultLimit: number, stream?: StreamOutput): SearchResponse {
	const response = asRecord(payload);
	if (!response) {
		throw new SearchProviderError("openai", "OpenAI Responses API returned an invalid response", 502);
	}
	if (response.error || (response.status !== undefined && response.status !== "completed")) {
		throw new SearchProviderError(
			"openai",
			`OpenAI Responses API response did not complete successfully${errorDetail(response.error)}`,
			502,
		);
	}

	const output = Array.isArray(response.output) ? response.output.map(asRecord).filter(record => record !== null) : [];
	// A compact terminal may omit just the calls or just the messages. Prefer each
	// final group over its streamed copy so neither usage nor text is counted twice.
	const items = (type: string) => {
		const final = output.filter(item => item.type === type);
		return final.length > 0 || !stream ? final : stream.items.filter(item => item.type === type);
	};
	const calls = items("web_search_call");
	const searchCalls = calls.filter(item => item.status === undefined || item.status === "completed");
	if (searchCalls.length === 0 && (calls.length > 0 || !stream?.searchCompleted)) {
		throw new SearchProviderError(
			"openai",
			"OpenAI returned a completion without running web search (no web_search_call); refusing to treat a non-search answer as a search result",
			502,
		);
	}

	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	const sourceIndexes = new Map<string, number>();
	const citationIndexes = new Map<string, number>();
	const addSource = (urlValue: unknown, titleValue?: unknown, citedTextValue?: string): void => {
		if (typeof urlValue !== "string") return;
		const url = urlValue.trim();
		if (!url) return;
		const title = typeof titleValue === "string" && titleValue.trim() ? titleValue.trim() : url;
		const citedText = citedTextValue?.trim() || undefined;
		const sourceIndex = sourceIndexes.get(url);
		if (sourceIndex === undefined) {
			sourceIndexes.set(url, sources.length);
			sources.push({ title, url, ...(citedText ? { snippet: citedText } : {}) });
		} else {
			const source = sources[sourceIndex];
			if (source.title === url && title !== url) source.title = title;
			if (citedText && !source.snippet) source.snippet = citedText;
		}

		const citationIndex = citationIndexes.get(url);
		if (citationIndex === undefined) {
			citationIndexes.set(url, citations.length);
			citations.push({ title, url, ...(citedText ? { citedText } : {}) });
		} else {
			const citation = citations[citationIndex];
			if (citation.title === url && title !== url) citation.title = title;
			if (citedText && !citation.citedText) citation.citedText = citedText;
		}
	};

	const answerParts: string[] = [];
	for (const item of items("message")) {
		if (!Array.isArray(item.content)) continue;
		for (const rawPart of item.content) {
			const part = asRecord(rawPart);
			if (!part) continue;
			const text = typeof part.text === "string" ? part.text : "";
			if (part.type === "output_text" && text.trim()) answerParts.push(text.trim());
			const annotations = Array.isArray(part.annotations) ? part.annotations : [];
			for (const rawAnnotation of annotations) {
				const annotation = asRecord(rawAnnotation);
				if (!annotation || annotation.type !== "url_citation") continue;
				const start = annotation.start_index;
				const end = annotation.end_index;
				const citedText =
					typeof start === "number" && typeof end === "number" && start >= 0 && end > start
						? text.slice(start, end)
						: undefined;
				addSource(annotation.url, annotation.title, citedText);
			}
		}
		if (Array.isArray(item.annotations)) {
			for (const rawAnnotation of item.annotations) {
				const annotation = asRecord(rawAnnotation);
				if (annotation?.type !== "url_citation") continue;
				addSource(annotation.url, annotation.title);
			}
		}
	}

	const searchQueries: string[] = [];
	for (const item of searchCalls) {
		const action = asRecord(item.action);
		if (typeof action?.query === "string" && action.query.trim()) searchQueries.push(action.query.trim());
		if (Array.isArray(action?.queries)) {
			for (const query of action.queries) {
				if (typeof query === "string" && query.trim()) searchQueries.push(query.trim());
			}
		}
		for (const group of [action?.sources, item.sources, item.results]) {
			if (!Array.isArray(group)) continue;
			for (const rawSource of group) {
				const source = asRecord(rawSource);
				if (source) addSource(source.url ?? source.source_website_url, source.title ?? source.caption);
			}
		}
	}

	const answer =
		answerParts.join("\n\n") ||
		(typeof response.output_text === "string" && response.output_text.trim()) ||
		stream?.deltas.join("").trim() ||
		undefined;
	if (!answer && sources.length === 0) {
		throw new SearchProviderError("openai", "OpenAI web search returned no answer or sources", 502);
	}

	// Annotated answer URLs are collected first, so the hard cap keeps them ahead of merely consulted sources.
	const limitedSources = sources.slice(0, resultLimit);
	const limitedCitations = citations.slice(0, resultLimit);
	const usageRecord = asRecord(response.usage);
	const usage: SearchUsage = {};
	if (typeof usageRecord?.input_tokens === "number") usage.inputTokens = usageRecord.input_tokens;
	if (typeof usageRecord?.output_tokens === "number") usage.outputTokens = usageRecord.output_tokens;
	if (typeof usageRecord?.total_tokens === "number") usage.totalTokens = usageRecord.total_tokens;
	const searchRequests = searchCalls.filter(item => asRecord(item.action)?.type === "search").length;
	if (searchRequests > 0) usage.searchRequests = searchRequests;
	const model = response.model ?? stream?.created?.model;
	const requestId = response.id ?? stream?.created?.id;

	return {
		provider: "openai",
		answer,
		sources: limitedSources,
		citations: limitedCitations.length > 0 ? limitedCitations : undefined,
		searchQueries: searchQueries.length > 0 ? [...new Set(searchQueries)] : undefined,
		usage: Object.keys(usage).length > 0 ? usage : undefined,
		model: typeof model === "string" ? model : modelId,
		requestId: typeof requestId === "string" ? requestId : undefined,
		authMode: "api_key",
	};
}

/** Execute API-billed web search through the selected OpenAI Responses model. */
export async function searchOpenAIResponses(params: SearchParams): Promise<SearchResponse> {
	if (params.modelRegistry.authStorage.keys.source(params.model.provider)?.kind === "oauth") {
		throw new SearchProviderError(
			"openai",
			`OpenAI API web search requires API-key credentials; OAuth credentials for "${params.model.provider}" are not supported.`,
		);
	}

	const resultLimit = clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS);
	const body = buildRequestBody(params);
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	const result = await withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const headers = new Headers(configuredHeaders);
			headers.set("Authorization", `Bearer ${apiKey}`);
			headers.set("Content-Type", "application/json");
			applySessionHeader(headers, params.model.compat, params.sessionId);
			const signal = withHardTimeout(params.signal, params.timeoutMs);
			const url = responsesEndpoint(params.model.baseUrl);
			for (;;) {
				signal.throwIfAborted();
				const response = await (params.fetch ?? fetch)(url, {
					method: "POST",
					headers,
					body: JSON.stringify(body),
					signal,
				});
				if (response.ok) return { response, signal };
				const failure = asRecord(await response.json().catch(() => null));
				if (!body.stream || !rejectsStream(response.status, failure))
					throw httpError(response.status, failure?.error);
				delete body.stream;
			}
		},
		{
			signal: params.signal,
			missingKeyMessage: `OpenAI API credentials not found for selected provider "${params.model.provider}".`,
		},
	);
	// Once the host accepts a billed request, even a quota-shaped stream error
	// must not send the same search through another credential.
	return parseResponse(result.response, result.signal, params.model.id, resultLimit);
}

/** Search provider for OpenAI's API-billed Responses web_search tool. */
export class OpenAIProvider extends SearchProvider {
	readonly id = "openai";
	readonly label = "OpenAI API";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		const credentialSource = authStorage.keys.source(model?.provider ?? "openai");
		return credentialSource !== undefined && credentialSource.kind !== "oauth";
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchOpenAIResponses(params);
	}
}
