import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Message, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { BorderedLoader, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import type { CrustConfig } from "./config.ts";
import { handoffPromptWithState, mergeCompactInstructions } from "./handoff-state.ts";
import { writeSessionYamlArchive } from "./yaml-archive.ts";

const HANDOFF_SYSTEM_PROMPT = `You are a context transfer assistant. Given conversation history and the user's goal for a new session, produce a concise, self-contained prompt that:
1. Summarizes key decisions, constraints, and findings from the previous session.
2. Lists modified or relevant file paths.
3. Clearly states the next task based on the user's goal.

Output only the prompt itself (no preamble).`;

function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

function getActiveBranchMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((m): m is AgentMessage => m !== undefined);
	}

	const compaction = branch[compactionIndex];
	const firstKeptIndex =
		compaction.type === "compaction" ? branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId) : -1;
	const slice = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];
	return slice.map(entryToMessage).filter((m): m is AgentMessage => m !== undefined);
}

function saveBranchArchive(ctx: ExtensionContext, config: CrustConfig, reason: string, note?: string) {
	const usage = ctx.getContextUsage();
	return writeSessionYamlArchive({
		archiveDir: config.yamlArchiveDir,
		cwd: ctx.cwd,
		branch: ctx.sessionManager.getBranch(),
		reason,
		note,
		model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		sessionFile: ctx.sessionManager.getSessionFile(),
		maxTurnChars: config.maxArchiveTurnChars,
		usage: usage
			? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent }
			: undefined,
	});
}

/**
 * Registers:
 * - Automatic YAML archiving inside `session_before_compact`
 * - `/archive-yaml [note]` manual snapshot command
 * - `/handoff <goal>` command that archives to YAML, summarizes, and switches to a fresh session
 */
export function registerArchiveAndHandoff(pi: ExtensionAPI, config: CrustConfig): void {
	pi.on("session_before_compact", async (event, ctx) => {
		// Pi native auto-compact does not accept extension customInstructions; stash
		// continuity in the YAML note. Manual ctx.compact()/`/compact` can still pass focus.
		const continuity = mergeCompactInstructions(ctx.cwd, config);
		const note = [event.customInstructions, continuity].filter(Boolean).join("\n\n") || undefined;
		const res = saveBranchArchive(ctx, config, `compact-${event.reason}`, note);
		if (ctx.hasUI) {
			if (res.ok) {
				ctx.ui.notify(`Archived session history to ${res.filePath}`, "info");
			} else {
				ctx.ui.notify(`YAML archive skipped: ${res.error}`, "warning");
			}
		}
		return undefined;
	});

	pi.registerCommand("archive-yaml", {
		description: "Save current session branch to a YAML archive file",
		handler: async (args, ctx) => {
			const res = saveBranchArchive(ctx, config, "manual", args.trim() || undefined);
			if (res.ok) {
				ctx.ui.notify(`Saved YAML archive: ${res.filePath}`, "info");
			} else {
				ctx.ui.notify(`Failed to save YAML archive: ${res.error}`, "error");
			}
		},
	});

	pi.registerCommand("handoff", {
		description: "Archive session to YAML, generate focused handoff prompt, and start a fresh session",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/handoff requires interactive TUI mode", "error");
				return;
			}
			if (!ctx.model) {
				ctx.ui.notify("No active model selected", "error");
				return;
			}

			const goal = args.trim();
			if (!goal) {
				ctx.ui.notify("Usage: /handoff <goal for new session>", "error");
				return;
			}

			const messages = getActiveBranchMessages(ctx.sessionManager.getBranch());
			if (messages.length === 0) {
				ctx.ui.notify("No conversation to hand off", "error");
				return;
			}

			const archiveRes = saveBranchArchive(ctx, config, "handoff", goal);
			const archiveNote = archiveRes.ok ? `\n\nPrevious session YAML archive: ${archiveRes.filePath}` : "";
			const conversationText = serializeConversation(convertToLlm(messages));
			const currentSessionFile = ctx.sessionManager.getSessionFile();

			const generated = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
				const loader = new BorderedLoader(tui, theme, "Generating /handoff prompt...");
				loader.onAbort = () => done(null);

				const run = async () => {
					const userMessage: Message = {
						role: "user",
						content: [
							{
								type: "text",
								text: `## Conversation History\n\n${conversationText}\n\n## Goal for Next Session\n\n${goal}`,
							},
						],
						timestamp: Date.now(),
					};
					const response = await ctx.modelRegistry.complete(
						ctx.model!,
						{ systemPrompt: HANDOFF_SYSTEM_PROMPT, messages: [userMessage] },
						{ signal: loader.signal, cacheRetention: "none", sessionId: uuidv7() },
					);
					if (response.stopReason === "aborted") return null;
					return response.content
						.filter((c): c is { type: "text"; text: string } => c.type === "text")
						.map((c) => c.text)
						.join("\n");
				};

				run()
					.then(done)
					.catch((err) => {
						console.error("Handoff generation failed:", err);
						done(null);
					});
				return loader;
			});

			if (generated === null) {
				ctx.ui.notify("Handoff cancelled", "info");
				return;
			}

			const withState = handoffPromptWithState(ctx.cwd, config, `${generated}${archiveNote}`);
			const editedPrompt = await ctx.ui.editor("Review /handoff prompt", withState);
			if (editedPrompt === undefined) {
				ctx.ui.notify("Handoff cancelled", "info");
				return;
			}

			const switchResult = await ctx.newSession({
				parentSession: currentSessionFile,
				withSession: async (replacementCtx) => {
					replacementCtx.ui.setEditorText(editedPrompt);
					replacementCtx.ui.notify(
						archiveRes.ok
							? `Handoff ready (archived to ${archiveRes.filePath}). Press Enter to start.`
							: "Handoff ready. Press Enter to start.",
						"info",
					);
				},
			});

			if (switchResult.cancelled) {
				ctx.ui.notify("New session cancelled", "info");
			}
		},
	});
}
