import { tryParseJson } from "@oh-my-pi/pi-utils";
import type { TaskItem } from "./task-details";

// Flat calls and batch items already default blank names and agents. A batch
// rejects a root agent, and can inherit a legacy root isolation request.
const spawnFields = ["effort", "isolated", "outputSchema", "schemaMode", "tools"] as const;
const fallbackFields = {
	flat: spawnFields,
	item: [...spawnFields, "wake"],
	batch: ["agent", "isolated", "wake"],
} as const;

/** Return a writable copy only for placeholders that survive lenient or streamed dispatch. */
export function taskPlaceholderCopy<T extends TaskItem>(input: T, shape: keyof typeof fallbackFields): T | undefined {
	let copy: T | undefined;
	for (const key of fallbackFields[shape]) {
		const value = input[key];
		// The wire explicitly accepts outputSchema: null as a caller override.
		if (
			(value === undefined && Object.hasOwn(input, key)) ||
			(value === null && key !== "outputSchema") ||
			(typeof value === "string" && value.trim() === "") ||
			(key === "tools" && Array.isArray(value) && value.length === 0)
		) {
			copy ??= { ...input };
			delete copy[key];
		}
	}
	return copy;
}

/** Raw calls must not silently turn malformed controls into defaults or reach a string-only consumer. */
export function invalidTaskOption(item: TaskItem, label: string): string | undefined {
	for (const key of ["agent", "name", "solutionSpace"] as const) {
		const value = item[key];
		if (value == null) continue;
		if (typeof value !== "string") return `${label} requires a string for \`${key}\`.`;
		// Native validation can stringify containers. They aren't agent identifiers or names.
		if (key !== "solutionSpace" && (value.startsWith("[") || value.startsWith("{")) && tryParseJson(value) !== null) {
			return `${label} requires a name, not JSON, for \`${key}\`.`;
		}
	}
	if (Array.isArray(item.outputSchema))
		return `${label} has an invalid output schema: expected a schema, not an array.`;
	if (item.isolated !== undefined && typeof item.isolated !== "boolean") {
		return `${label} requires a boolean for \`isolated\`.`;
	}
	if (item.schemaMode !== undefined && item.schemaMode !== "permissive" && item.schemaMode !== "strict") {
		return `${label} has an invalid \`schemaMode\`. Use "permissive" or "strict".`;
	}
	if (
		item.tools !== undefined &&
		(!Array.isArray(item.tools) || !item.tools.every(name => typeof name === "string" && name.trim() !== ""))
	) {
		return `${label} requires an array of non-empty tool names for \`tools\`.`;
	}
	return undefined;
}
