import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { applyModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { lookupBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { HookSelector } from "../src/ui/overlays/pickers/hook-selector";
import { initTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mountLayer } from "./helpers/layer-terminal";

const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";
function model(selector: string) {
	const result = getBundledModel("anthropic", selector.slice("anthropic/".length));
	if (!result) throw new Error(`Missing fixture model ${selector}`);
	return result;
}

describe("model preset picker", () => {
	let root: TempDir;
	let auth: AuthStorage;
	let registry: ModelRegistry;
	const sessions: AgentSession[] = [];
	let serial = 0;

	beforeAll(async () => {
		root = TempDir.createSync("omp-session-presets-");
		auth = await AuthStorage.create(path.join(root.path(), "auth.db"));
		auth.keys.setRuntime("anthropic", "test-key");
		registry = new ModelRegistry(auth, path.join(root.path(), "models.yml"));
		initTheme();
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});
	afterAll(() => {
		auth.close();
		root.removeSync();
	});

	function settings() {
		const result = Settings.isolated();
		result.setModelRole("default", SONNET);
		cfgDefaultThinkingLevel.set(result, Effort.Low);
		cfgModelPresets.setEntry(result, "alpha", {
			modelRoles: { default: SONNET, smol: SONNET },
			defaultThinkingLevel: Effort.Low,
		});
		cfgModelPresets.setEntry(result, "zulu", {
			modelRoles: { default: OPUS, smol: OPUS },
			defaultThinkingLevel: Effort.High,
		});
		return result;
	}

	function create(config: Settings) {
		const manager = SessionManager.create(root.path(), path.join(root.path(), `sessions-${serial++}`));
		const session = new AgentSession({
			agent: new Agent({
				initialState: {
					model: model(SONNET),
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
					thinkingLevel: Effort.Low,
				},
			}),
			sessionManager: manager,
			settings: config,
			modelRegistry: registry,
		});
		manager.appendMessage(createAssistantMessage("Ready to continue"));
		sessions.push(session);
		manager.appendMessage({ role: "user", content: "Continue the task", timestamp: Date.now() });
		return session;
	}

	/** Open `/modelpreset` without arguments, press `keys`, and return each frame drawn before a key. */
	async function pick(session: AgentSession, keys: readonly string[]): Promise<string[]> {
		const frames: string[] = [];
		const showHookSelector: InteractiveModeContext["showHookSelector"] = async (title, options, dialogOptions) => {
			let picked: string | undefined;
			const selector = mountLayer(() =>
				HookSelector({
					title,
					options,
					initialIndex: dialogOptions?.initialIndex,
					onSelect: value => {
						picked = value;
					},
					onCancel() {},
				}),
			);
			try {
				for (const key of keys) {
					frames.push(Bun.stripANSI(selector.render(100).join("\n")));
					selector.handleInput(key);
				}
				return picked;
			} finally {
				selector.dispose();
			}
		};
		const runtime = {
			draftDetached: true,
			ctx: {
				session,
				settings: session.settings,
				showHookSelector,
				statusLine: { refresh() {} },
				updateEditorBorderColor() {},
				showStatus() {},
				showWarning(message: string) {
					throw new Error(message);
				},
			},
		} as unknown as TuiSlashCommandRuntime;
		await lookupBuiltinSlashCommand("modelpreset")!.handleTui!(
			{ name: "modelpreset", args: "", text: "/modelpreset" },
			runtime,
		);
		return frames;
	}

	it("marks the current preset independently of the cursor and switches using the unadorned name", async () => {
		const session = create(settings());
		await applyModelPreset(session.settings, session, "zulu");
		const frames = await pick(session, ["\x1b[A", "\r"]);
		for (const frame of frames) {
			expect(frame).toMatch(/zulu[^]*Current/);
			expect(frame).not.toContain("modified");
		}
		expect(session.settings.sessionModelPreset?.preset).toBe("alpha");
		expect(session.model?.id).toBe(model(SONNET).id);
	});

	it("marks the current preset modified once the session's effort leaves the preset's", async () => {
		const session = create(settings());
		await applyModelPreset(session.settings, session, "zulu");
		session.setThinkingLevel(Effort.Low);
		const [frame] = await pick(session, ["\x1b"]);
		expect(frame).toMatch(/zulu[^]*Current \(modified\)/);
		expect(session.settings.sessionModelPreset?.preset).toBe("zulu");
	});
});
