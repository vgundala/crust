import fs from "node:fs";
import path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import YAML from "yaml";

export interface ArchivedToolCall {
	id?: string;
	name: string;
	arguments?: unknown;
}

export interface ArchivedTurn {
	id: string;
	timestamp: string;
	type: string;
	role?: string;
	toolName?: string;
	isError?: boolean;
	text: string;
	toolCalls?: ArchivedToolCall[];
}

export interface SessionArchivePayload {
	archivedAt: string;
	reason: string;
	note?: string;
	cwd: string;
	model?: string;
	sessionFile?: string;
	usage?: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	entryCount: number;
	turns: ArchivedTurn[];
}

function extractTextAndToolCalls(content: unknown): { text: string; toolCalls: ArchivedToolCall[] } {
	if (typeof content === "string") return { text: content, toolCalls: [] };
	if (!Array.isArray(content)) return { text: "", toolCalls: [] };

	const parts: string[] = [];
	const toolCalls: ArchivedToolCall[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const record = block as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") {
			parts.push(record.text);
		} else if (record.type === "toolCall" && typeof record.name === "string") {
			toolCalls.push({
				...(typeof record.id === "string" ? { id: record.id } : {}),
				name: record.name,
				...(record.arguments !== undefined ? { arguments: record.arguments } : {}),
			});
		} else if (record.type === "image") {
			parts.push("[image]");
		}
	}
	return { text: parts.join("\n").trim(), toolCalls };
}

function entryToArchivedTurn(entry: SessionEntry, maxTurnChars: number): ArchivedTurn | undefined {
	const applyLimit = (text: string): string => (maxTurnChars > 0 ? text.slice(0, maxTurnChars) : text);

	if (entry.type === "message") {
		const msg = entry.message as unknown as Record<string, unknown>;
		const role = typeof msg.role === "string" ? msg.role : "unknown";
		const { text, toolCalls } = extractTextAndToolCalls(msg.content);
		return {
			id: entry.id,
			timestamp: entry.timestamp,
			type: entry.type,
			role,
			...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
			...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
			text: applyLimit(text),
			...(toolCalls.length > 0 ? { toolCalls } : {}),
		};
	}

	if (entry.type === "compaction") {
		return {
			id: entry.id,
			timestamp: entry.timestamp,
			type: entry.type,
			text: applyLimit(entry.summary),
		};
	}

	if (entry.type === "branch_summary") {
		return {
			id: entry.id,
			timestamp: entry.timestamp,
			type: entry.type,
			text: applyLimit(entry.summary),
		};
	}

	return undefined;
}

/** Builds a structured archive object from active branch entries. */
export function buildSessionArchiveData(params: {
	branch: SessionEntry[];
	reason: string;
	note?: string;
	cwd: string;
	model?: string;
	sessionFile?: string;
	usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	maxTurnChars?: number;
	now?: Date;
}): SessionArchivePayload {
	const now = params.now ?? new Date();
	const maxTurnChars = params.maxTurnChars ?? 0;
	const turns = params.branch
		.map((entry) => entryToArchivedTurn(entry, maxTurnChars))
		.filter((t): t is ArchivedTurn => t !== undefined);

	return {
		archivedAt: now.toISOString(),
		reason: params.reason,
		...(params.note ? { note: params.note } : {}),
		cwd: params.cwd,
		...(params.model ? { model: params.model } : {}),
		...(params.sessionFile ? { sessionFile: params.sessionFile } : {}),
		...(params.usage ? { usage: params.usage } : {}),
		entryCount: params.branch.length,
		turns,
	};
}

function sanitizeFilenamePart(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-_]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
}

/** Writes the session branch archive atomically as YAML to `<archiveDir>/<timestamp>-<reason>.yaml`. */
export function writeSessionYamlArchive(params: {
	archiveDir: string;
	cwd: string;
	branch: SessionEntry[];
	reason: string;
	note?: string;
	model?: string;
	sessionFile?: string;
	usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	maxTurnChars?: number;
	now?: Date;
}): { ok: true; filePath: string } | { ok: false; error: string } {
	try {
		const now = params.now ?? new Date();
		const targetDir = path.isAbsolute(params.archiveDir)
			? params.archiveDir
			: path.join(params.cwd, params.archiveDir);
		fs.mkdirSync(targetDir, { recursive: true });

		const stamp = now.toISOString().replace(/[:.]/g, "-");
		const slug = sanitizeFilenamePart(params.reason) || "snapshot";
		const filePath = path.join(targetDir, `${stamp}-${slug}.yaml`);
		const tempPath = `${filePath}.tmp`;

		const payload = buildSessionArchiveData({ ...params, now });
		const yamlText = YAML.stringify(payload, { lineWidth: 100 });
		fs.writeFileSync(tempPath, yamlText, "utf8");
		fs.renameSync(tempPath, filePath);
		return { ok: true, filePath };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}
