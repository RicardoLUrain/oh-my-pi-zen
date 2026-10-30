import { describe, expect, it, vi } from "bun:test";
import { type AgentTool, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { convertTools } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executor from "@oh-my-pi/pi-coding-agent/task/executor";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

const exactModel = createMockModel({ id: "placeholder-target" });
const work = { task: "Read.", solutionSpace: "one observation" };

async function makeTool(batch: boolean, settings: Record<string, unknown> = {}, planMode = false) {
	mockDiscovery([testAgent()]);
	const run = vi.spyOn(executor, "runSubprocess").mockImplementation(async ({ id }) => taskResult(id));
	const tool = await TaskTool.create(
		taskSession(
			{ "task.batch": batch, "task.steps": false, "task.isolation.enabled": true, ...settings },
			{
				getPlanModeState: () => ({ enabled: planMode }),
				outputSchema: { type: "string" },
				outputSchemaMode: "strict",
				modelRegistry: {
					getAll: () => [exactModel],
					getAvailable: () => [exactModel],
					isBackgroundRefreshPending: () => false,
				},
			},
		),
	);
	const nativeArgs = (args: Record<string, unknown>) =>
		validateAgentToolArguments(tool as unknown as AgentTool, {
			type: "toolCall",
			id: "native-task",
			name: tool.name,
			arguments: args,
		});
	const spawn = (item: Record<string, unknown>) =>
		tool.execute("native-task", nativeArgs(batch ? { context: "Shared.", tasks: [item] } : item));
	return { tool, run, nativeArgs, spawn };
}

describe("native task optional placeholders", () => {
	useJobManagers();

	it.each([false, true])(
		"keeps model optional unless the provider requires nullable fields (batch=%s)",
		async batch => {
			const { tool } = await makeTool(batch, { "task.perCallModel": "on" });
			const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
			for (const strict of [false, true]) {
				const [wire] = convertTools(
					[
						strict
							? { name: tool.name, description: tool.description, parameters: tool.parameters, strict }
							: tool,
					],
					true,
					model,
				);
				if (wire?.type !== "function" || !isRecord(wire.parameters) || !isRecord(wire.parameters.properties)) {
					throw new Error("Expected object function parameters");
				}
				expect(wire.strict).toBe(strict);
				const tasks = wire.parameters.properties.tasks;
				const item = batch && isRecord(tasks) ? tasks.items : wire.parameters;
				if (!isRecord(item) || !isRecord(item.properties)) throw new Error("Expected task item properties");
				if (strict) {
					expect(item.required).toContain("model");
					expect(JSON.stringify(item.properties.model)).toContain('"type":"null"');
				} else {
					expect(item.required).not.toContain("model");
					expect(item.properties.model).toEqual({ type: "string" });
				}
			}
		},
	);

	it.each([false, true])(
		"routes empty selectors normally but still enforces the disabled gate (batch=%s)",
		async batch => {
			const { run, spawn } = await makeTool(batch, { "task.perCallModel": "off" });
			for (const model of [undefined, "", " \t ", [], null]) {
				const result = await spawn({ ...work, model, tools: [], isolated: false });
				expect(result.isError).not.toBe(true);
				expect(run.mock.calls.at(-1)?.[0].modelOverride).toEqual([]);
			}
			for (const model of ["mock/placeholder-target", ["mock/placeholder-target"], [""]]) {
				const result = await spawn({ ...work, model });
				expect(result.isError).toBe(true);
				expect(taskText(result)).toContain("task.perCallModel: off");
			}
			expect(run).toHaveBeenCalledTimes(5);
		},
	);

	it.each([false, true])("accepts an approved selector, not malformed substitutes (batch=%s)", async batch => {
		const { run, spawn } = await makeTool(batch, {
			"task.perCallModel": "on",
			modelRoles: { review: "mock/placeholder-target" },
		});
		const result = await spawn({ ...work, model: "mock/placeholder-target", tools: [], isolated: false });
		expect(result.isError).not.toBe(true);
		expect(run.mock.calls[0]?.[0].modelOverride).toEqual(["mock/placeholder-target"]);
		for (const model of [["mock/placeholder-target"], [""], {}, false]) {
			const invalid = await spawn({ ...work, model });
			expect(invalid.isError).toBe(true);
			expect(taskText(invalid)).toContain("invalid `model` value");
		}
		expect(run).toHaveBeenCalledTimes(1);
	});

	it.each([null, " \t "])("defaults batch and item wake after lenient fallback (wake=%p)", async wake => {
		const { tool, run, nativeArgs } = await makeTool(true, { "task.enableEffort": true, "task.structured": true });
		// Any root agent forces lenient dispatch to forward the original arguments.
		const args = nativeArgs({
			agent: "",
			model: null,
			context: "Shared.",
			wake,
			tasks: [
				{ ...work, model: "", effort: " ", wake, tools: [], isolated: false, outputSchema: {}, schemaMode: " " },
				{
					...work,
					model: null,
					effort: null,
					wake,
					tools: null,
					isolated: null,
					outputSchema: null,
					schemaMode: null,
				},
			],
		});
		expect(args.agent).toBe("");
		const original = structuredClone(args);
		const result = await tool.execute("native-task", args);
		expect(result.isError).not.toBe(true);
		expect(run).toHaveBeenCalledTimes(2);
		expect(run.mock.calls.map(([options]) => options)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ outputSchemaSource: "caller", outputSchema: {}, outputSchemaMode: "strict" }),
				expect.objectContaining({ outputSchemaSource: "caller", outputSchema: null, outputSchemaMode: "strict" }),
			]),
		);
		expect(args).toEqual(original);
	});

	it("keeps ordered instructions and inherits the session schema when flat options are blank", async () => {
		const { run, spawn } = await makeTool(false, { "task.steps": true, "task.structured": true });
		const result = await spawn({
			steps: ["Read.", "Summarize."],
			model: null,
			effort: " ",
			tools: " ",
			outputSchema: " ",
			schemaMode: " ",
		});
		expect(result.isError).not.toBe(true);
		expect(run.mock.calls[0]?.[0]).toMatchObject({ outputSchemaSource: "session", outputSchemaMode: "strict" });
	});

	it("distinguishes a blank isolation request from explicit false in plan mode", async () => {
		const { tool, run } = await makeTool(false, {}, true);
		const absent = await tool.execute("blank", { ...work, isolated: " " });
		expect(absent.isError).not.toBe(true);
		const explicit = await tool.execute("explicit", { ...work, isolated: false });
		expect(explicit.isError).toBe(true);
		expect(taskText(explicit)).toContain("unavailable in plan mode");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("preserves required input and malformed options for refusal before dispatch", async () => {
		const { spawn, run } = await makeTool(false, { "task.structured": true });
		for (const [options, message] of [
			[{ task: "" }, "Missing `task`"],
			[{ effort: [] }, "invalid `effort`"],
			[{ schemaMode: "loose" }, "`schemaMode`"],
			[{ isolated: {} }, "`isolated`"],
			[{ tools: [""] }, "`tools`"],
			[{ outputSchema: false }, "false schema rejects all outputs"],
			[{ outputSchema: [] }, "output schema"],
		] as const) {
			const result = await spawn({ ...work, model: "", ...options });
			expect(result.isError).toBe(true);
			expect(taskText(result)).toContain(message);
		}
		expect(run).not.toHaveBeenCalled();
	});

	it("rejects misplaced selectors and bad wake policies without launching a valid sibling", async () => {
		const { tool, run, nativeArgs } = await makeTool(true);
		for (const [root, item, message] of [
			[{ agent: "reviewer" }, {}, "tasks[].agent"],
			[{ model: "mock/placeholder-target" }, {}, "tasks[].model"],
			[{ wake: [] }, {}, "invalid `wake`"],
			[{}, { wake: "later" }, "invalid `wake`"],
			[{}, { agent: [] }, "`agent`"],
			[{}, { name: {} }, "`name`"],
		] as const) {
			const args = nativeArgs({ agent: " ", ...root, context: "Shared.", tasks: [work, { ...work, ...item }] });
			const result = await tool.execute("native-task", args);
			expect(result.isError).toBe(true);
			expect(taskText(result)).toContain(message);
		}
		expect(run).not.toHaveBeenCalled();
	});
});
