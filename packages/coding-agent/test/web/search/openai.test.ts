import { afterEach, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getGroundedSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchOpenAIResponses } from "@oh-my-pi/pi-coding-agent/web/search/providers/openai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const API_KEY = "selected-openai-api-key";
const storages: Array<{ close(): void }> = [];

afterEach(() => {
	for (const storage of storages.splice(0)) storage.close();
	resetSettingsForTest();
});

interface ModelOptions {
	provider?: string;
	requestModelId?: string;
	reasoningMode?: "pro";
	compat?: { supportsNamedToolChoice: boolean };
}

/** Search params over a selected OpenAI Responses model whose fetch answers `body` and records requests. */
function setup(body: Record<string, unknown> | ((attempt: number) => Response), modelOptions: ModelOptions = {}) {
	const authStorage = createInMemoryAuthStorage();
	storages.push(authStorage);
	authStorage.keys.setRuntime(modelOptions.provider ?? "openai", API_KEY);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { ignoreLocalModelConfig: true });
	const model = buildModel({
		id: "gpt-5.6-luna",
		name: "Selected OpenAI API model",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://openai-grounding.example.test/v1/",
		headers: { "X-Selected-Route": "catalog-model" },
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...modelOptions,
	});
	const requests: { url: string; headers: Headers; body: Record<string, unknown>; signal?: AbortSignal | null }[] = [];
	const fetch: FetchImpl = async (input, init) => {
		requests.push({
			url: String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)),
			signal: init?.signal,
		});
		return typeof body === "function" ? body(requests.length) : Response.json(body);
	};
	const params: SearchParams = {
		query: "Bun latest release",
		systemPrompt: "Use hosted web search and cite sources.",
		authStorage,
		modelRegistry,
		model,
		fetch,
	};
	return { params, requests };
}

const searchCall = (action: Record<string, unknown>) => ({ type: "web_search_call", status: "completed", action });
const answer = (text: string, annotations?: unknown[]) => ({
	type: "message",
	content: [{ type: "output_text", text, annotations }],
});
const grounded = { output: [searchCall({ type: "search", query: "lookup" }), answer("Found it.")] };
const streamHeaders = { "Content-Type": "text/event-stream; charset=utf-8" };

function sseResponse(...events: unknown[]): Response {
	const bytes = new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""));
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (let offset = 0; offset < bytes.length; offset += 17) {
					controller.enqueue(bytes.subarray(offset, offset + 17));
				}
				controller.close();
			},
		}),
		{ headers: streamHeaders },
	);
}

describe("OpenAI API-billed Responses web search", () => {
	it("dispatches streamed grounding through the selected model and counts echoed output only once", async () => {
		const query = '"Responses web search" -legacy site:docs.openai.com after:2026-01-01';
		const docs = { url: "https://docs.openai.com/search", title: "OpenAI Search Docs" };
		const call = { id: "ws_1", ...searchCall({ type: "search", query, sources: [{ type: "url", ...docs }] }) };
		const message = {
			id: "msg_1",
			...answer("Bun v1.2 launched.", [{ type: "url_citation", ...docs, start_index: 0, end_index: 18 }]),
		};
		const { params, requests } = setup(() =>
			sseResponse(
				{ type: "response.created", response: { status: "in_progress" } },
				{ type: "response.web_search_call.completed", item_id: call.id, output_index: 0 },
				{ type: "response.output_item.done", output_index: 0, item: call },
				{
					type: "response.output_text.delta",
					item_id: message.id,
					output_index: 1,
					content_index: 0,
					delta: "Intermediate output",
				},
				{ type: "response.output_item.done", output_index: 1, item: message },
				{
					type: "response.completed",
					response: {
						status: "completed",
						id: "resp-openai-search-1",
						model: "gpt-5.6-luna",
						output: [call, message],
						usage: { input_tokens: 120, output_tokens: 35, total_tokens: 155 },
					},
				},
			),
		);
		const provider = await getGroundedSearchProvider("openai");
		const result = await provider.search({
			...params,
			query: 'site:docs.openai.com "Responses web search" -legacy after:2026-01-01',
		});

		const [seen] = requests;
		expect(seen.url).toBe("https://openai-grounding.example.test/v1/responses");
		expect(seen.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
		expect(seen.headers.get("x-selected-route")).toBe("catalog-model");
		expect(seen.body).toMatchObject({
			model: "gpt-5.6-luna",
			instructions: "Use hosted web search and cite sources.",
			input: query,
			tools: [{ type: "web_search", filters: { allowed_domains: ["docs.openai.com"] } }],
			tool_choice: { type: "web_search" },
			include: ["web_search_call.action.sources"],
			store: false,
			stream: true,
		});
		expect(result).toMatchObject({
			provider: "openai",
			answer: "Bun v1.2 launched.",
			sources: [{ ...docs, snippet: "Bun v1.2 launched." }],
			citations: [{ ...docs, citedText: "Bun v1.2 launched." }],
			searchQueries: [query],
			usage: { inputTokens: 120, outputTokens: 35, totalTokens: 155, searchRequests: 1 },
			model: "gpt-5.6-luna",
			requestId: "resp-openai-search-1",
			authMode: "api_key",
		});
	});

	it("recovers completed calls, citations and identity when response.done carries only usage", async () => {
		const docs = { url: "https://bun.sh/docs", title: "Bun docs" };
		const other = { url: "https://bun.sh/blog", title: "Bun blog" };
		const { params } = setup(() =>
			sseResponse(
				{ type: "response.created", response: { id: "resp_1", model: "resolved-model", status: "in_progress" } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: {
						id: "ws_1",
						...searchCall({
							type: "search",
							queries: ["Bun", "Bun docs"],
							sources: [{ type: "url", url: docs.url }],
						}),
						results: [{ source_website_url: other.url, caption: other.title }],
					},
				},
				{ type: "response.output_text.delta", delta: "Bun docs" },
				{
					type: "response.output_item.done",
					output_index: 1,
					item: answer("Bun docs", [{ type: "url_citation", ...docs, start_index: 0, end_index: 3 }]),
				},
				{ type: "response.done", response: { usage: { total_tokens: 42 } } },
			),
		);
		const result = await searchOpenAIResponses(params);
		expect(result).toMatchObject({
			model: "resolved-model",
			requestId: "resp_1",
			answer: "Bun docs",
			searchQueries: ["Bun", "Bun docs"],
			usage: { totalTokens: 42, searchRequests: 1 },
		});
		expect(result.sources).toEqual([{ ...docs, snippet: "Bun" }, other]);
		expect(result.citations).toEqual([{ ...docs, citedText: "Bun" }, other]);
	});

	it("joins text deltas when only the search completion event proves the tool ran", async () => {
		const { params } = setup(() =>
			sseResponse(
				{ type: "response.web_search_call.in_progress", item_id: "ws_1", output_index: 0 },
				{ type: "response.web_search_call.searching", item_id: "ws_1", output_index: 0 },
				{ type: "response.web_search_call.completed", item_id: "ws_1", output_index: 0 },
				{ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: "Bun " },
				{
					type: "response.output_text.delta",
					item_id: "msg_1",
					output_index: 1,
					content_index: 0,
					delta: "发布了。",
				},
				{ type: "response.completed", response: { status: "completed", output: [] } },
			),
		);
		expect((await searchOpenAIResponses(params)).answer).toBe("Bun 发布了。");
	});

	it("keeps streamed sources when the final response repeats only the message", async () => {
		const source = { url: "https://bun.sh", title: "Bun" };
		const { params } = setup(() =>
			sseResponse(
				{ type: "response.output_item.done", item: searchCall({ type: "search", sources: [source] }) },
				{ type: "response.output_item.done", item: answer("Draft") },
				{ type: "response.completed", response: { output: [answer("Final")] } },
			),
		);
		expect(await searchOpenAIResponses(params)).toMatchObject({
			answer: "Final",
			sources: [source],
			usage: { searchRequests: 1 },
		});
	});

	it("accepts a plain JSON reply from a host that rejects named tool choices", async () => {
		const source = { url: "https://search.example.test/string-only", title: "String-only result" };
		const { params, requests } = setup(
			{
				output: [
					searchCall({ type: "search", query: "lookup", sources: [{ type: "url", ...source }] }),
					answer("Found it."),
				],
			},
			{ compat: { supportsNamedToolChoice: false } },
		);
		const result = await searchOpenAIResponses(params);
		expect(requests).toHaveLength(1);
		expect(requests[0].body).toMatchObject({
			tools: [{ type: "web_search" }],
			tool_choice: "required",
			stream: true,
		});
		expect(result).toMatchObject({ answer: "Found it.", sources: [source], usage: { searchRequests: 1 } });
	});

	it.each([
		{ live: true, tool: { type: "web_search" } },
		{ live: false, tool: { type: "web_search", external_web_access: false } },
	])("sends $tool for providers.openaiExternalWebAccess=$live", async ({ live, tool }) => {
		await Settings.init({ inMemory: true, overrides: { "providers.openaiExternalWebAccess": live } });
		const { params, requests } = setup(grounded);
		await searchOpenAIResponses(params);
		expect(requests[0].body.tools).toEqual([tool]);
	});

	it("labels a LiteLLM search with the conversation session header", async () => {
		const { params, requests } = setup(grounded, { provider: "litellm" });
		await searchOpenAIResponses({ ...params, sessionId: "session-1" });
		expect(requests[0].headers.get("x-litellm-session-id")).toBe("session-1");
	});

	it("counts search actions without counting page actions", async () => {
		const url = "https://search.example.test/result";
		const { params } = setup({
			output: [
				searchCall({ type: "search", query: "mixed", sources: [{ type: "url", url, title: "Search result" }] }),
				searchCall({ type: "open_page", url }),
				searchCall({ type: "find_in_page", url, pattern: "result" }),
				answer("The page contains the result."),
			],
		});
		expect(await searchOpenAIResponses(params)).toMatchObject({
			answer: "The page contains the result.",
			sources: [{ url, title: "Search result" }],
			usage: { searchRequests: 1 },
		});
	});

	it("uses the upstream wire id and sends the role's reasoning effort alongside the Pro mode", async () => {
		const { params, requests } = setup(grounded, { requestModelId: "gpt-5.6-pro", reasoningMode: "pro" });
		await searchOpenAIResponses({ ...params, thinkingLevel: ThinkingLevel.High });
		expect(requests[0].body).toMatchObject({
			model: "gpt-5.6-pro",
			reasoning: { effort: "high", mode: "pro" },
			store: false,
		});
	});

	it("hard-caps sources while keeping annotated answer URLs ahead of consulted sources", async () => {
		const cited = { url: "https://cited.example.test/11", title: "Answer citation" };
		const consulted = Array.from({ length: 10 }, (_, i) => ({
			url: `https://results.example.test/${i + 1}`,
			title: `Result ${i + 1}`,
		}));
		const { params } = setup({
			output: [
				{ type: "web_search_call", action: { query: "source cap", sources: consulted } },
				answer("The answer cites a source beyond the cap.", [{ type: "url_citation", ...cited }]),
			],
		});
		const result = await searchOpenAIResponses({ ...params, numSearchResults: 10 });
		expect(result.sources).toHaveLength(10);
		expect(result.sources[0]).toMatchObject(cited);
		expect(result.sources.some(source => source.url === "https://results.example.test/10")).toBe(false);
		expect(result.citations).toHaveLength(10);
		expect(result.citations).toContainEqual(cited);
	});

	it.each([
		["error", { type: "error", code: "server_error", message: `Rejected key ${API_KEY}` }],
		[
			"failed",
			{
				type: "response.failed",
				response: { status: "failed", error: { code: "unsupported_parameter", param: "stream", message: API_KEY } },
			},
		],
		["incomplete", { type: "response.incomplete", response: { status: "incomplete" } }],
		["unsuccessful completion", { type: "response.completed", response: { status: "incomplete" } }],
		["missing completion payload", { type: "response.completed" }],
		["invalid event", null],
	])("rejects a streamed %s without accepting, replaying or leaking partial output", async (_name, terminal) => {
		const { params, requests } = setup(() =>
			sseResponse(
				{ type: "response.output_item.done", item: searchCall({ sources: [{ url: "https://bun.sh" }] }) },
				{ type: "response.output_text.delta", delta: "Partial answer" },
				terminal,
			),
		);
		const error = await searchOpenAIResponses(params).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ provider: "openai", status: 502 });
		expect(String(error)).not.toContain(API_KEY);
		expect(requests).toHaveLength(1);
	});

	it.each([
		["EOF", ""],
		["DONE without completion", "data: [DONE]\n\n"],
		["truncated completion JSON", 'data: {"type":"response.completed","response":'],
		["malformed event JSON", "data: not-json\n\n"],
	])("rejects a stream ending with %s after partial search results", async (_name, tail) => {
		const { params, requests } = setup(
			() =>
				new Response(
					'data: {"type":"response.output_item.done","item":{"type":"web_search_call","status":"completed","action":{"sources":[{"url":"https://bun.sh"}]}}}\n\n' +
						'data: {"type":"response.output_text.delta","delta":"Partial answer"}\n\n' +
						tail,
					{ headers: streamHeaders },
				),
		);
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({ provider: "openai", status: 502 });
		expect(requests).toHaveLength(1);
	});

	it.each(["failed", "incomplete", "cancelled"])(
		"rejects a JSON %s response even with partial results",
		async status => {
			const { params } = setup({ status, ...grounded });
			await expect(searchOpenAIResponses(params)).rejects.toMatchObject({ provider: "openai", status: 502 });
		},
	);

	it("propagates stream transport failures rather than accepting or replaying partial output", async () => {
		const failure = new Error("connection reset");
		const { params, requests } = setup(
			() =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"type":"response.output_text.delta","delta":"Partial answer"}\n\n',
								),
							);
						},
						pull(controller) {
							controller.error(failure);
						},
					}),
					{ headers: streamHeaders },
				),
		);
		await expect(searchOpenAIResponses(params)).rejects.toBe(failure);
		expect(requests).toHaveLength(1);
	});

	it.each([
		{ name: "no search", events: [] },
		{ name: "unfinished search", events: [{ type: "response.web_search_call.searching", item_id: "ws_1" }] },
		{
			name: "failed search",
			events: [
				{ type: "response.web_search_call.completed", item_id: "ws_1" },
				{ type: "response.output_item.done", item: { id: "ws_1", type: "web_search_call", status: "failed" } },
			],
		},
	])("rejects streamed answers with $name even when the response completed", async ({ events }) => {
		const { params } = setup(() =>
			sseResponse(...events, {
				type: "response.completed",
				response: { status: "completed", output: [answer("Unsupported answer.")] },
			}),
		);
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({
			provider: "openai",
			status: 502,
			message: expect.stringContaining("no web_search_call"),
		});
	});

	it.each([
		{ output: [answer("An unsupported answer.")], message: "no web_search_call" },
		{ output: [{ type: "web_search_call", action: { query: "no results" } }], message: "no answer or sources" },
	])("rejects a response with $message", async ({ output, message }) => {
		const { params } = setup({ output });
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({
			provider: "openai",
			status: 502,
			message: expect.stringContaining(message),
		});
	});

	const unsupported = { type: "invalid_request_error", code: "unsupported_parameter", param: "stream" };
	it.each([
		{ status: 400, body: { error: unsupported } },
		{ status: 400, body: { error: { message: "Unrecognized request argument supplied: stream" } } },
		{ status: 422, body: { detail: [{ type: "extra_forbidden", loc: ["body", "stream"], input: true }] } },
	])("omits only stream after a $status schema rejection: $body", async ({ status, body }) => {
		const { params, requests } = setup(attempt =>
			attempt === 1 ? Response.json(body, { status }) : Response.json(grounded),
		);
		expect(await searchOpenAIResponses(params)).toMatchObject({ answer: "Found it.", authMode: "api_key" });
		expect(requests).toHaveLength(2);
		const [first, retry] = requests;
		expect(first.body).toEqual({ ...retry.body, stream: true });
		expect(retry.body).not.toHaveProperty("stream");
		expect(retry.url).toBe(first.url);
		expect(retry.signal).toBe(first.signal);
		expect(retry.headers.get("authorization")).toBe(`Bearer ${API_KEY}`);
		expect(retry.headers.get("x-selected-route")).toBe("catalog-model");
	});

	it("does not replay a second stream rejection", async () => {
		const { params, requests } = setup(() => Response.json({ error: unsupported }, { status: 422 }));
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({ provider: "openai", status: 422 });
		expect(requests.map(request => request.body.stream)).toEqual([true, undefined]);
	});

	it.each([
		{ status: 400, body: { error: { ...unsupported, param: "stream_options" } } },
		{
			status: 400,
			body: { error: { param: "stream", message: "Your organization must be verified to stream this model." } },
		},
		{ status: 400, body: { error: { message: "Unsupported parameter: 'tools' in stream mode" } } },
		{ status: 400, body: { error: unsupported, id: "resp_started", output: grounded.output } },
		{ status: 403, body: { error: unsupported } },
		{ status: 500, body: { error: unsupported } },
	])("does not remove stream or replay HTTP $status: $body", async ({ status, body }) => {
		const { params, requests } = setup(() => Response.json(body, { status }));
		await expect(searchOpenAIResponses(params)).rejects.toMatchObject({ provider: "openai", status });
		expect(requests).toHaveLength(1);
	});

	it("does not retry a network failure even if it mentions stream support", async () => {
		const failure = new Error("stream is not supported");
		const { params, requests } = setup(() => {
			throw failure;
		});
		await expect(searchOpenAIResponses(params)).rejects.toBe(failure);
		expect(requests).toHaveLength(1);
	});

	it("does not send OAuth credentials to the API-key endpoint", async () => {
		const { params, requests } = setup(grounded, { provider: "search-oauth-test" });
		const { authStorage, model } = params;
		authStorage.keys.removeRuntime(model.provider);
		await authStorage.credentials.set(model.provider, {
			type: "oauth",
			access: "oauth-token",
			refresh: "refresh-token",
			expires: Date.now() + 3_600_000,
		});
		const provider = await getGroundedSearchProvider("openai");
		expect(await provider.isAvailable(authStorage, model)).toBe(false);
		await expect(provider.search(params)).rejects.toMatchObject({
			provider: "openai",
			message: expect.stringContaining("API-key credentials"),
		});
		expect(requests).toHaveLength(0);
	});

	it.each([
		{
			status: 400,
			message: "OpenAI Responses API rejected the request (400)",
			body: `API key ${API_KEY} was rejected`,
		},
		{ status: 401, message: "OpenAI API key was rejected (401)", body: `API key ${API_KEY} was rejected` },
		{ status: 429, message: "OpenAI API rate limit reached (429)", body: `API key ${API_KEY} was rejected` },
		{
			status: 401,
			message: "OpenAI API key was rejected (401): type=invalid_request_error, code=invalid_api_key",
			body: JSON.stringify({
				error: {
					message: `Incorrect API key provided: ${API_KEY}`,
					type: "invalid_request_error",
					code: "invalid_api_key",
					param: null,
				},
			}),
		},
	])(
		"maps HTTP $status to a fallback error without the credential-bearing body",
		async ({ status, message, body }) => {
			const headers = body.startsWith("{") ? { "Content-Type": "application/json" } : undefined;
			const { params, requests } = setup(() => new Response(body, { status, headers }));
			const error = await searchOpenAIResponses(params).catch((caught: unknown) => caught);
			expect(error).toMatchObject({ provider: "openai", status, message });
			expect(String(error)).not.toContain(API_KEY);
			expect(requests).toHaveLength(1);
		},
	);
});
