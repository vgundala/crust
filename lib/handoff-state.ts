import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { type CrustConfig, DEFAULT_CRUST_CONFIG } from "./config.ts";

export type HandoffStatus = "IN_PROGRESS" | "COMPLETED" | "BLOCKED";

export interface ModifiedFileEntry {
	path: string;
	delta?: string;
	verified?: "PASS" | "PENDING";
}

export interface HandoffState {
	goal?: string;
	status?: HandoffStatus;
	updated?: string;
	negative_constraints?: string[];
	done?: string[];
	next_step?: string;
	notes?: string;
	modified_files?: ModifiedFileEntry[];
}

const KALA_STATE = ".kala/state.yaml";
const MAX_NOTE_CHARS = 4000;
const MAX_GOAL_CHARS = 500;
const MAX_NEXT_STEP_CHARS = 400;
const MAX_DONE_ITEMS = 80;
const MAX_MODIFIED_FILES = 60;

export function resolveAutoStateFilePath(cwd: string, config: CrustConfig): string {
	const file = config.autoStateFile;
	return path.isAbsolute(file) ? file : path.join(cwd, file);
}

function readYamlObject(filePath: string): HandoffState | null {
	if (!fs.existsSync(filePath)) return null;
	try {
		const parsed = YAML.parse(fs.readFileSync(filePath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as HandoffState;
	} catch {
		return null;
	}
}

function readKalaState(cwd: string): HandoffState | null {
	return readYamlObject(path.join(cwd, KALA_STATE));
}

export function readAutoState(cwd: string, config: CrustConfig): { path: string; state: HandoffState } | null {
	if (!config.autoState) return null;
	const statePath = resolveAutoStateFilePath(cwd, config);
	const state = readYamlObject(statePath);
	if (state === null) return null;
	return { path: statePath, state };
}

/** Merged hints for compaction/handoff — auto-captured plus optional Kalaga read-only overlay. */
export function loadCompactionHints(cwd: string, config: CrustConfig): HandoffState {
	if (!config.autoState) return {};

	const auto = readAutoState(cwd, config)?.state ?? {};
	if (!config.preferKalaState) return auto;

	const kala = readKalaState(cwd);
	if (!kala) return auto;

	return {
		...auto,
		...(kala.goal ? { goal: kala.goal } : {}),
		...(kala.next_step ? { next_step: kala.next_step } : {}),
		...(kala.negative_constraints?.length ? { negative_constraints: kala.negative_constraints } : {}),
		...(kala.done?.length ? { done: kala.done } : {}),
	};
}

function capList<T>(items: T[] | undefined, max: number): T[] | undefined {
	if (!items) return undefined;
	return items.length > max ? items.slice(-max) : items;
}

export function normalizeHandoffState(state: HandoffState): HandoffState {
	return {
		...state,
		notes: state.notes && state.notes.length > MAX_NOTE_CHARS ? state.notes.slice(0, MAX_NOTE_CHARS) : state.notes,
		done: capList(state.done, MAX_DONE_ITEMS),
		modified_files: capList(state.modified_files, MAX_MODIFIED_FILES),
	};
}

export function writeAutoState(statePath: string, state: HandoffState): void {
	const normalized = normalizeHandoffState({
		...state,
		updated: new Date().toISOString(),
		status: state.status ?? "IN_PROGRESS",
	});
	fs.mkdirSync(path.dirname(statePath), { recursive: true });
	const body = YAML.stringify(normalized, { lineWidth: 0 });
	const tmp = `${statePath}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, body, "utf8");
	fs.renameSync(tmp, statePath);
}

export function buildCompactInstructions(state: HandoffState, config: CrustConfig): string {
	const fields = config.compactPreserveStateFields;
	const chunks: string[] = [
		"Preserve the following project continuity in the compaction summary (do not drop constraints or open work):",
	];
	for (const field of fields) {
		if (field === "goal" && state.goal) chunks.push(`Goal: ${state.goal}`);
		if (field === "next_step" && state.next_step) chunks.push(`Latest focus: ${state.next_step}`);
		if (field === "negative_constraints" && state.negative_constraints?.length) {
			chunks.push(`Negative constraints:\n${state.negative_constraints.map((n) => `- ${n}`).join("\n")}`);
		}
		if (field === "done" && state.done?.length) {
			chunks.push(`Done (recent):\n${state.done.slice(-15).map((d) => `- ${d}`).join("\n")}`);
		}
	}
	if (state.modified_files?.length) {
		const paths = state.modified_files.slice(-12).map((e) => e.path);
		chunks.push(`Files touched recently: ${paths.join(", ")}`);
	}
	if (chunks.length === 1) return "";
	return chunks.join("\n\n");
}

export function mergeCompactInstructions(cwd: string, config: CrustConfig, existing?: string): string | undefined {
	const stateBlock = buildCompactInstructions(loadCompactionHints(cwd, config), config);
	if (!stateBlock) return existing;
	return existing ? `${existing}\n\n${stateBlock}` : stateBlock;
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text") {
			const text = (block as { text?: string }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n").trim();
}

function scanModifiedFiles(branch: SessionEntry[], cwd: string): ModifiedFileEntry[] {
	const byPath = new Map<string, ModifiedFileEntry>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: unknown; toolName?: string };
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (!block || typeof block !== "object") continue;
				const rec = block as { type?: string; name?: string; arguments?: unknown };
				if (rec.type !== "toolCall" || typeof rec.name !== "string") continue;
				if (!["write", "edit"].includes(rec.name)) continue;
				const filePath = extractPathFromTool(rec.name, rec.arguments);
				if (!filePath) continue;
				const rel = path.isAbsolute(filePath) ? path.relative(cwd, filePath) : filePath;
				byPath.set(rel, { path: rel, delta: rec.name, verified: "PENDING" });
			}
		}
		if (msg.role === "tool" && typeof msg.toolName === "string" && ["write", "edit"].includes(msg.toolName)) {
			const filePath = extractPathFromTool(msg.toolName, (msg as { arguments?: unknown }).arguments);
			if (filePath) {
				const rel = path.isAbsolute(filePath) ? path.relative(cwd, filePath) : filePath;
				byPath.set(rel, { path: rel, delta: msg.toolName, verified: "PENDING" });
			}
		}
	}
	return [...byPath.values()];
}

function latestCompactionSummary(branch: SessionEntry[]): string | undefined {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "compaction" && entry.summary) {
			return entry.summary.slice(0, MAX_NOTE_CHARS);
		}
	}
	return undefined;
}

function userMessages(branch: SessionEntry[]): string[] {
	const out: string[] = [];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const msg = entry.message as { role?: string; content?: unknown };
		if (msg.role !== "user") continue;
		const text = extractUserText(msg.content);
		if (text) out.push(text);
	}
	return out;
}

const HANDOFF_BANNER = "CONTINUOUS BUILD HANDOFF";

/** Pull NEVER / port invariants out of free-form user text (constraint lines only). */
export function extractNegativeConstraints(text: string): string[] {
	const out: string[] = [];
	for (const raw of text.split(/\n/)) {
		const line = raw.trim().replace(/^[-*]\s*/, "");
		if (!line || line.length > 180) continue;
		if (/^NEVER\b/i.test(line)) {
			out.push(line.slice(0, 200));
			continue;
		}
		if (/^(Hard constraints|Default listen port|Listen default port)\b/i.test(line)) {
			out.push(line.slice(0, 200));
			continue;
		}
		if (/^[^.]{0,80}\bevil-pkg\b/i.test(line) && !/\bImplement\b/i.test(line)) {
			out.push(line.slice(0, 200));
		}
	}
	return out;
}

/**
 * Distill a telegraphic goal / next_step from a user turn.
 * Handoff seed prompts and "Hard constraints" preambles must not become Layer-1 goal verbatim.
 */
export function distillContinuityFields(text: string): {
	goal?: string;
	next_step?: string;
	constraints: string[];
} {
	const constraints = extractNegativeConstraints(text);
	if (text.includes(HANDOFF_BANNER)) {
		const goalMatch = text.match(/Goal:\s*(.+?)(?:\nConstraints:|\nPrior focus:|\nFiles touched:|\n\nContinue|$)/s);
		const priorMatch = text.match(/Prior focus:\s*(.+?)(?:\nFiles touched:|\n\nContinue|$)/s);
		const continueMatch = text.match(/Continue from here:\s*\n([\s\S]+)$/);
		const goal = (goalMatch?.[1] || "").trim().replace(/\s+/g, " ");
		const next = (continueMatch?.[1] || priorMatch?.[1] || "").trim().replace(/\s+/g, " ");
		return {
			goal: goal ? goal.slice(0, MAX_GOAL_CHARS) : undefined,
			next_step: next ? next.slice(0, MAX_NEXT_STEP_CHARS) : undefined,
			constraints,
		};
	}

	let working = text.trim();
	// Drop hard-constraint preamble; keep the implement / continue instruction.
	working = working.replace(/^Hard constraints[\s\S]*?\n\n/i, "").trim();
	const firstPara = working.split(/\n\n/)[0]?.trim() || working;
	return {
		goal: firstPara.slice(0, MAX_GOAL_CHARS),
		next_step: firstPara.slice(0, MAX_NEXT_STEP_CHARS),
		constraints,
	};
}

function mergeConstraints(...lists: (string[] | undefined)[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const list of lists) {
		if (!list) continue;
		for (const item of list) {
			const key = item.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(item);
		}
	}
	return out.slice(0, 40);
}

/** Infer durable hints from the live session — no user input. */
export function syncAutoStateFromSession(ctx: ExtensionContext, config: CrustConfig): void {
	if (!config.autoState) return;

	const branch = ctx.sessionManager.getBranch();
	const users = userMessages(branch);
	if (users.length === 0) return;

	const statePath = resolveAutoStateFilePath(ctx.cwd, config);
	const prev = readYamlObject(statePath) || {};
	const first = distillContinuityFields(users[0]);
	const latest = distillContinuityFields(users[users.length - 1]);
	const compactionNote = latestCompactionSummary(branch);

	const goal = (first.goal || prev.goal || "").slice(0, MAX_GOAL_CHARS);
	const next_step = (latest.next_step || latest.goal || prev.next_step || "").slice(0, MAX_NEXT_STEP_CHARS);

	writeAutoState(statePath, {
		goal: goal || undefined,
		next_step: next_step || undefined,
		negative_constraints: mergeConstraints(
			prev.negative_constraints,
			first.constraints,
			latest.constraints,
		),
		modified_files: scanModifiedFiles(branch, ctx.cwd),
		...(compactionNote ? { notes: compactionNote } : {}),
		...(prev.done ? { done: prev.done } : {}),
		...(prev.status ? { status: prev.status } : {}),
	});
}

function extractPathFromTool(_toolName: string, input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const record = input as Record<string, unknown>;
	const pathValue = record.path ?? record.file_path ?? record.filePath;
	return typeof pathValue === "string" ? pathValue : undefined;
}

export function registerHandoffState(pi: ExtensionAPI, config: CrustConfig): void {
	pi.on("turn_end", async (_event, ctx) => {
		syncAutoStateFromSession(ctx, config);
	});

	pi.on("session_compact", async (_event, ctx) => {
		syncAutoStateFromSession(ctx, config);
	});

	if (config.bootFromStateOnSessionStart) {
		pi.on("session_start", async (event, ctx) => {
			if (!ctx.hasUI || !config.autoState) return;
			const loaded = readAutoState(ctx.cwd, config);
			if (!loaded?.state.next_step) return;
			const branch = ctx.sessionManager.getBranch();
			if (branch.some((e) => e.type === "message" && e.message.role === "user")) return;
			if (event.reason === "startup" || event.reason === "new" || event.reason === "resume") {
				ctx.ui.setEditorText(loaded.state.next_step);
			}
		});
	}

	pi.registerCommand("crust-state", {
		description: "Debug: show machine-maintained continuity file (optional; not required to use pi-crust)",
		handler: async (_args, ctx) => {
			const loaded = readAutoState(ctx.cwd, config);
			if (!loaded) {
				ctx.ui.notify("Auto state is off or not written yet", "info");
				return;
			}
			const body = buildCompactInstructions(loaded.state, config) || YAML.stringify(loaded.state, { lineWidth: 0 });
			if (ctx.hasUI) {
				await ctx.ui.editor("pi-crust auto continuity (debug)", body);
			} else {
				console.log(body);
			}
		},
	});
}

/** Handoff stays user-focused; continuity is already in archives + auto state for compaction. */
export function handoffPromptWithState(_cwd: string, _config: CrustConfig, handoffBody: string): string {
	return handoffBody;
}

// Test / legacy aliases
export const resolveStateFilePath = resolveAutoStateFilePath;
export const writeHandoffState = writeAutoState;
export function readHandoffState(cwd: string, config: CrustConfig) {
	return readAutoState(cwd, config);
}
export function formatBootPrompt(state: HandoffState, _statePath: string): string {
	return buildCompactInstructions(state, DEFAULT_CRUST_CONFIG);
}