import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import {
	allPlanStepsComplete,
	extractPlanSteps,
	isSafeReadOnlyCommand,
	markDoneSteps,
	type PlanStep,
} from "./plan-utils.ts";

const PLAN_TOOLS = ["read", "bash", "grep", "find", "ls"];
const DEFAULT_NORMAL_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const DISABLED_IN_PLAN = new Set(["edit", "write"]);

interface PersistedPlanState {
	enabled: boolean;
	executing: boolean;
	steps: PlanStep[];
	savedTools?: string[];
}

function isAssistantMessage(msg: AgentMessage): msg is AssistantMessage {
	return msg.role === "assistant" && Array.isArray(msg.content);
}

function getAssistantText(msg: AssistantMessage): string {
	return msg.content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return (block as { thinking?: string }).thinking ?? "";
			return "";
		})
		.join("\n");
}

/**
 * Registers lean Plan Mode (/plan, Ctrl+Alt+P, --plan, /todos):
 * - Disables write/edit and restricts bash to read-only commands while planning
 * - Strips plan-mode prompt injection when not active (zero baseline prompt bloat)
 * - Tracks numbered "Plan:" steps via [DONE:n] markers during execution
 */
export function registerPlanMode(pi: ExtensionAPI): void {
	let planEnabled = false;
	let executing = false;
	let steps: PlanStep[] = [];
	let savedTools: string[] | undefined;

	pi.registerFlag("plan", {
		description: "Start session in read-only plan mode",
		type: "boolean",
		default: false,
	});

	const updateUi = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		if (executing && steps.length > 0) {
			const done = steps.filter((s) => s.completed).length;
			ctx.ui.setStatus("pi-crust-plan", ctx.ui.theme.fg("accent", `plan: ${done}/${steps.length}`));
			const lines = steps.map((s) =>
				s.completed
					? ctx.ui.theme.fg("success", "☑ ") + ctx.ui.theme.fg("muted", ctx.ui.theme.strikethrough(s.text))
					: `${ctx.ui.theme.fg("muted", "☐ ")}${s.text}`,
			);
			ctx.ui.setWidget("pi-crust-todos", lines);
		} else if (planEnabled) {
			ctx.ui.setStatus("pi-crust-plan", ctx.ui.theme.fg("warning", "plan: read-only"));
			ctx.ui.setWidget("pi-crust-todos", undefined);
		} else {
			ctx.ui.setStatus("pi-crust-plan", undefined);
			ctx.ui.setWidget("pi-crust-todos", undefined);
		}
	};

	const persist = () => {
		const state: PersistedPlanState = { enabled: planEnabled, executing, steps, savedTools };
		pi.appendEntry("pi-crust-plan", state);
	};

	const enterPlanTools = () => {
		if (!savedTools) savedTools = pi.getActiveTools();
		const active = new Set([...savedTools.filter((t) => !DISABLED_IN_PLAN.has(t)), ...PLAN_TOOLS]);
		pi.setActiveTools([...active]);
	};

	const restoreTools = () => {
		pi.setActiveTools(savedTools ?? DEFAULT_NORMAL_TOOLS);
		savedTools = undefined;
	};

	const togglePlan = (ctx: ExtensionContext) => {
		planEnabled = !planEnabled;
		executing = false;
		steps = [];
		if (planEnabled) {
			enterPlanTools();
			if (ctx.hasUI) ctx.ui.notify("Plan mode ON (read-only exploration; write/edit disabled).", "info");
		} else {
			restoreTools();
			if (ctx.hasUI) ctx.ui.notify("Plan mode OFF (full tools restored).", "info");
		}
		updateUi(ctx);
		persist();
	};

	pi.registerCommand("plan", {
		description: "Toggle read-only plan mode",
		handler: async (_args, ctx) => togglePlan(ctx),
	});

	pi.registerCommand("todos", {
		description: "Show tracked plan steps",
		handler: async (_args, ctx) => {
			if (steps.length === 0) {
				ctx.ui.notify("No active plan steps. Use /plan first.", "info");
				return;
			}
			const list = steps.map((s) => `${s.step}. ${s.completed ? "✓" : "○"} ${s.text}`).join("\n");
			ctx.ui.notify(`Plan Steps:\n${list}`, "info");
		},
	});

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan mode",
		handler: async (ctx) => togglePlan(ctx),
	});

	pi.on("tool_call", async (event) => {
		if (!planEnabled) return undefined;
		if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			return { block: true, reason: "Plan mode is read-only. Disable /plan before modifying files." };
		}
		if (isToolCallEventType("bash", event) && !isSafeReadOnlyCommand(event.input.command)) {
			return {
				block: true,
				reason: `Plan mode: bash command is not in the read-only allowlist. Toggle /plan to run mutating commands.`,
			};
		}
		return undefined;
	});

	pi.on("context", async (event) => {
		if (planEnabled) return undefined;
		return {
			messages: event.messages.filter((m) => {
				const msg = m as AgentMessage & { customType?: string };
				if (msg.customType === "pi-crust-plan-context") return false;
				if (msg.role === "user" && typeof msg.content === "string" && msg.content.includes("[PLAN MODE ACTIVE]")) {
					return false;
				}
				if (
					msg.role === "user" &&
					Array.isArray(msg.content) &&
					msg.content.some((c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"))
				) {
					return false;
				}
				return true;
			}),
		};
	});

	pi.on("before_agent_start", async (event) => {
		if (event.messageType !== "user") return undefined;

		if (planEnabled) {
			return {
				message: {
					customType: "pi-crust-plan-context",
					content: `[PLAN MODE ACTIVE]
Read-only exploration mode: write/edit are disabled and bash is restricted to read-only commands.
Analyze the codebase and output a concise numbered plan under a "Plan:" header:

Plan:
1. First step
2. Second step`,
					display: false,
				},
			};
		}

		if (executing && steps.length > 0) {
			const remaining = steps.filter((s) => !s.completed).map((s) => `${s.step}. ${s.text}`).join("\n");
			return {
				message: {
					customType: "pi-crust-plan-exec",
					content: `[EXECUTING PLAN]\nRemaining steps:\n${remaining}\n\nInclude [DONE:n] as you complete each step.`,
					display: false,
				},
			};
		}
		return undefined;
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!executing || steps.length === 0 || !isAssistantMessage(event.message)) return;
		markDoneSteps(getAssistantText(event.message), steps);
		updateUi(ctx);
		persist();
	});

	pi.on("agent_end", async (event, ctx) => {
		if (executing && steps.length > 0) {
			const last = [...event.messages].reverse().find(isAssistantMessage);
			if (last && allPlanStepsComplete(getAssistantText(last))) {
				for (const s of steps) s.completed = true;
			}
			if (steps.every((s) => s.completed)) {
				const summary = steps.map((s) => `~~${s.text}~~`).join("\n");
				pi.sendMessage(
					{ customType: "pi-crust-plan-done", content: `**Plan Complete** ✓\n\n${summary}`, display: true },
					{ deliverAs: "nextTurn" },
				);
				executing = false;
				steps = [];
				updateUi(ctx);
				persist();
			}
			return;
		}

		if (!planEnabled || !ctx.hasUI) return;
		const last = [...event.messages].reverse().find(isAssistantMessage);
		if (!last) return;

		const extracted = extractPlanSteps(getAssistantText(last));
		if (extracted.length === 0) return;
		steps = extracted;
		persist();

		const choice = await ctx.ui.select("Plan ready — next step?", [
			"Execute plan (restore tools & track progress)",
			"Stay in plan mode",
			"Refine plan",
		]);

		if (choice?.startsWith("Execute")) {
			planEnabled = false;
			executing = true;
			restoreTools();
			updateUi(ctx);
			persist();
			const stepList = steps.map((s) => `${s.step}. ${s.text}`).join("\n");
			pi.sendMessage(
				{
					customType: "pi-crust-plan-execute",
					content: `Execute the approved plan:\n\n${stepList}\n\nMark completed steps with [DONE:n].`,
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} else if (choice === "Refine plan") {
			const refinement = await ctx.ui.editor("Refine plan instructions:", "");
			if (refinement?.trim()) {
				pi.sendUserMessage(refinement.trim(), { deliverAs: "followUp" });
			}
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("plan") === true) planEnabled = true;

		const entries = ctx.sessionManager.getEntries();
		const lastPlan = entries
			.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === "pi-crust-plan")
			.pop() as { data?: PersistedPlanState } | undefined;

		if (lastPlan?.data) {
			planEnabled = lastPlan.data.enabled ?? planEnabled;
			executing = lastPlan.data.executing ?? executing;
			steps = lastPlan.data.steps ?? steps;
			savedTools = lastPlan.data.savedTools ?? savedTools;
		}

		if (planEnabled) enterPlanTools();
		updateUi(ctx);
	});
}
