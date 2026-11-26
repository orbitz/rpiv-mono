/**
 * workflow-execution-host tests — the root-gated provider registration hook.
 * The execution-host provider lives in a process-global,
 * last-writer-wins box; a detached child re-loading rpiv-core must NOT register
 * it (else the next /wf dispatches through the child instance). The hook gates on
 * session_start: ROOT launcher (hasUI + real ui) registers; a foreground child
 * (branded relay ui) and any non-UI session do not.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the rpiv-workflow /startup seam so registration is observable without the
// real provider box — registerWorkflowExecutionHostProvider() imports it lazily.
const registerWorkflowExecutionHost = vi.fn();
vi.mock("@juicesharp/rpiv-workflow/startup", () => ({ registerWorkflowExecutionHost }));

import { createLaneRelayUiContext } from "./lane-relay-ui.ts";
import { invalidateModelsConfigCache } from "./models-config.ts";
import { SINGLE_UNIT_KEY } from "./run-lane-registry.ts";
import {
	registerWorkflowExecutionHostProvider,
	registerWorkflowExecutionHostProviderHook,
} from "./workflow-execution-host.ts";

type SessionStartHandler = (ev: unknown, ctx: unknown) => unknown | Promise<unknown>;

function makePi(): { pi: ExtensionAPI; sessionStart: () => SessionStartHandler | undefined } {
	let handler: SessionStartHandler | undefined;
	const pi = {
		on: vi.fn((event: string, h: SessionStartHandler) => {
			if (event === "session_start") handler = h;
		}),
	} as unknown as ExtensionAPI;
	return { pi, sessionStart: () => handler };
}

const REAL_UI = { notify: vi.fn(), setStatus: vi.fn() } as unknown as ExtensionUIContext;

beforeEach(() => {
	registerWorkflowExecutionHost.mockClear();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("registerWorkflowExecutionHostProviderHook", () => {
	it("registers the provider on the ROOT launcher's session_start", async () => {
		const { pi, sessionStart } = makePi();
		registerWorkflowExecutionHostProviderHook(pi);
		await sessionStart()!({}, { hasUI: true, ui: REAL_UI });
		expect(registerWorkflowExecutionHost).toHaveBeenCalledTimes(1);
	});

	it("does NOT register for a detached foreground child (branded relay ui)", async () => {
		const { pi, sessionStart } = makePi();
		registerWorkflowExecutionHostProviderHook(pi);
		const relay = createLaneRelayUiContext(REAL_UI, "child-run", SINGLE_UNIT_KEY);
		await sessionStart()!({}, { hasUI: true, ui: relay });
		expect(registerWorkflowExecutionHost).not.toHaveBeenCalled();
	});

	it("does NOT register for a non-UI session (background fanout child / headless)", async () => {
		const { pi, sessionStart } = makePi();
		registerWorkflowExecutionHostProviderHook(pi);
		await sessionStart()!({}, { hasUI: false, ui: undefined });
		expect(registerWorkflowExecutionHost).not.toHaveBeenCalled();
	});
});

describe("provider resolveExtensions", () => {
	const configDir = join(process.env.HOME!, ".config", "rpiv-pi");
	const configFilePath = join(configDir, "models.json");

	const providerOf = async () => {
		await registerWorkflowExecutionHostProvider();
		return registerWorkflowExecutionHost.mock.calls.at(-1)![0] as {
			resolveExtensions?: (id: { workflow: string; stage: string; skill: string }) => readonly string[] | undefined;
		};
	};

	beforeEach(() => {
		mkdirSync(configDir, { recursive: true });
		invalidateModelsConfigCache();
	});
	afterEach(() => {
		invalidateModelsConfigCache();
	});

	it("returns defaults ∪ skills[skill] — both axes are unioned at load", async () => {
		writeFileSync(
			configFilePath,
			JSON.stringify({
				defaults: { extensions: ["pi-loop-police"] },
				skills: { grade: { extensions: ["rpiv-web-tools"] } },
			}),
			"utf-8",
		);
		const provider = await providerOf();

		expect(provider.resolveExtensions!({ workflow: "wf", stage: "s", skill: "grade" })).toEqual([
			"pi-loop-police",
			"rpiv-web-tools",
		]);
		// A skill with no entry inherits the defaults grant.
		expect(provider.resolveExtensions!({ workflow: "wf", stage: "s", skill: "other" })).toEqual(["pi-loop-police"]);
	});

	it("honours [] on the skill entry and returns undefined when neither axis grants", async () => {
		writeFileSync(
			configFilePath,
			JSON.stringify({
				defaults: { extensions: ["pi-loop-police"] },
				skills: { bare: { extensions: [] } },
			}),
			"utf-8",
		);
		const provider = await providerOf();

		expect(provider.resolveExtensions!({ workflow: "wf", stage: "s", skill: "bare" })).toBeUndefined();
	});

	it("returns undefined when neither axis grants", async () => {
		const provider = await providerOf();
		expect(provider.resolveExtensions!({ workflow: "wf", stage: "s", skill: "grade" })).toBeUndefined();
	});
});
