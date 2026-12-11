import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import type { CrustConfig, PermissionMode } from "./config.ts";

/** Resolves a possibly-nonexistent path through symlinks on its existing ancestor. */
export function resolveCanonicalPath(targetPath: string, cwd: string): string {
	const expanded = targetPath.startsWith("~/") ? path.join(os.homedir(), targetPath.slice(2)) : targetPath;
	const abs = path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded);

	try {
		return fs.realpathSync(abs);
	} catch {
		const parts: string[] = [];
		let cursor = abs;
		while (cursor !== path.dirname(cursor)) {
			parts.unshift(path.basename(cursor));
			cursor = path.dirname(cursor);
			try {
				const realBase = fs.realpathSync(cursor);
				return path.join(realBase, ...parts);
			} catch {
				// Keep walking up until an existing directory is found
			}
		}
		return abs;
	}
}

/**
 * Matches secret patterns cleanly on path segments/basenames/extensions so
 * ".key" blocks "server.key" without false-positives on "src/keyboard.ts".
 */
export function matchesSecretPattern(targetPath: string, patterns: readonly string[]): string | undefined {
	const normalized = targetPath.replace(/\\/g, "/");
	const base = path.posix.basename(normalized).toLowerCase();
	const segments = normalized.toLowerCase().split("/").filter(Boolean);

	for (const rawPattern of patterns) {
		const pattern = rawPattern.toLowerCase();
		if (pattern === ".env") {
			if (base === ".env" || base.startsWith(".env.")) return rawPattern;
			continue;
		}
		if (pattern.startsWith(".") && !pattern.includes("/") && pattern.length > 1) {
			// Extension rule (e.g. ".pem", ".key") or hidden credential filename (".git-credentials")
			if (base === pattern || base.endsWith(pattern)) return rawPattern;
			continue;
		}
		if (pattern.endsWith("/")) {
			const dirName = pattern.slice(0, -1);
			if (segments.includes(dirName)) return rawPattern;
			continue;
		}
		if (base === pattern || base.startsWith(`${pattern}.`) || base.startsWith(`${pattern}_`)) {
			return rawPattern;
		}
		if (segments.includes(pattern)) {
			return rawPattern;
		}
	}
	return undefined;
}

/** Matches protected directory segments cleanly (e.g. ".git/", "node_modules/"). */
export function matchesProtectedDirectory(targetPath: string, patterns: readonly string[]): string | undefined {
	const normalized = targetPath.replace(/\\/g, "/");
	const segments = normalized.toLowerCase().split("/").filter(Boolean);

	for (const rawPattern of patterns) {
		const pattern = rawPattern.toLowerCase();
		if (pattern.endsWith("/")) {
			const dirName = pattern.slice(0, -1);
			if (segments.includes(dirName)) return rawPattern;
			continue;
		}
		if (matchesSecretPattern(normalized, [pattern])) {
			return rawPattern;
		}
	}
	return undefined;
}

/** Checks a file path (raw and symlink-resolved) against secret rules. */
export function checkSecretPath(targetPath: string, cwd: string, patterns: readonly string[]): string | undefined {
	return (
		matchesSecretPattern(targetPath, patterns) ??
		matchesSecretPattern(resolveCanonicalPath(targetPath, cwd), patterns)
	);
}

/** Checks a file path (raw and symlink-resolved) against protected-write rules. */
export function checkProtectedWritePath(
	targetPath: string,
	cwd: string,
	secretPatterns: readonly string[],
	protectedDirs: readonly string[],
): string | undefined {
	return (
		checkSecretPath(targetPath, cwd, secretPatterns) ??
		matchesProtectedDirectory(targetPath, protectedDirs) ??
		matchesProtectedDirectory(resolveCanonicalPath(targetPath, cwd), protectedDirs)
	);
}

/** Tokenizes a shell command into path-like fragments (handling simple quotes). */
export function extractBashTokens(command: string): string[] {
	const tokens: string[] = [];
	const re = /"([^"]*)"|'([^']*)'|([^\s;|&><()$`]+)/g;
	for (const match of command.matchAll(re)) {
		const tok = (match[1] ?? match[2] ?? match[3] ?? "").trim();
		if (tok) tokens.push(tok);
	}
	return tokens;
}

/** Mutating commands that may target a path token in the same command line. */
const BASH_MUTATING_VERBS =
	/\b(rm|rmdir|mv|cp|tee|truncate|chmod|chown|chgrp|ln|touch|mkdir|install|shred|dd)\b|\bsed\s+-i\b/i;

/** File redirects, excluding stdout/stderr sinks to /dev/null (read-only pipelines often use these). */
const BASH_FILE_REDIRECT = /(?:^|[^<])>{1,2}\s*(?!\/dev\/null\b)(\S+)/gi;

function extractBashRedirectTargets(command: string): string[] {
	const targets: string[] = [];
	for (const match of command.matchAll(BASH_FILE_REDIRECT)) {
		const target = (match[1] ?? "").replace(/^['"]|['"]$/g, "").trim();
		if (target) targets.push(target);
	}
	return targets;
}

/** Checks whether a bash command touches secret paths or attempts writes in protected dirs. */
export function inspectBashGuardrails(
	command: string,
	cwd: string,
	config: CrustConfig,
	bashRegexes: readonly RegExp[],
): { action: "allow" } | { action: "block"; reason: string } | { action: "confirm"; reason: string } {
	const tokens = extractBashTokens(command);

	for (const token of tokens) {
		// Skip pure CLI flags like --key or -e
		if (token.startsWith("-") && !token.includes("/") && !token.startsWith("-.")) continue;
		const secretMatch = checkSecretPath(token, cwd, config.secretPaths);
		if (secretMatch) {
			return { action: "block", reason: `Bash command references protected secret path (${secretMatch}): ${token}` };
		}
	}

	// Mutating verbs: any path token under a protected dir is treated as a write attempt.
	if (BASH_MUTATING_VERBS.test(command)) {
		for (const token of tokens) {
			if (token.startsWith("-")) continue;
			const protectedMatch = matchesProtectedDirectory(token, config.protectedWritePaths);
			if (protectedMatch) {
				return {
					action: "block",
					reason: `Bash command attempts to modify protected directory (${protectedMatch}): ${token}`,
				};
			}
		}
	}

	// Redirects: only the redirect *target* must be outside protected dirs (not read operands).
	for (const target of extractBashRedirectTargets(command)) {
		const protectedMatch = matchesProtectedDirectory(target, config.protectedWritePaths);
		if (protectedMatch) {
			return {
				action: "block",
				reason: `Bash command attempts to modify protected directory (${protectedMatch}): ${target}`,
			};
		}
	}

	if (bashRegexes.some((re) => re.test(command))) {
		return { action: "confirm", reason: "Potentially destructive bash command" };
	}

	return { action: "allow" };
}

function compileBashRegexes(patterns: readonly string[]): RegExp[] {
	const compiled: RegExp[] = [];
	for (const src of patterns) {
		try {
			compiled.push(new RegExp(src, "i"));
		} catch {
			// Skip malformed user pattern safely; /crust-doctor surfaces the exact error
		}
	}
	return compiled;
}

/**
 * Registers deterministic execution guardrails without adding system-prompt bloat:
 * - Boundary + symlink-aware secret protection across read, write, edit, grep, find, ls, and bash
 * - Protected directory write guards (.git/, node_modules/) across write, edit, and mutating bash
 * - Confirmation prompts on destructive bash commands
 * - Optional /crust-mode [guardrails|ask] interactive approval mode for all writes/bash
 */
export function registerGuardrails(pi: ExtensionAPI, config: CrustConfig): void {
	const bashRegexes = compileBashRegexes(config.dangerousBashPatterns);
	let mode: PermissionMode = config.permissionMode;

	const syncModeStatus = (ctx: { hasUI: boolean; ui: { setStatus: Function; theme: { fg: Function } } }) => {
		if (!ctx.hasUI) return;
		ctx.ui.setStatus(
			"pi-crust-mode",
			mode === "ask" ? ctx.ui.theme.fg("accent", "guard: ask") : undefined,
		);
	};

	pi.on("session_start", (_event, ctx) => syncModeStatus(ctx));

	pi.registerCommand("crust-mode", {
		description: "Switch guardrail mode: /crust-mode [guardrails|ask]",
		handler: async (args, ctx) => {
			const next = args.trim().toLowerCase();
			if (next === "ask" || next === "guardrails") {
				mode = next;
			} else if (!next) {
				mode = mode === "guardrails" ? "ask" : "guardrails";
			} else {
				ctx.ui.notify("Usage: /crust-mode [guardrails|ask]", "error");
				return;
			}
			syncModeStatus(ctx);
			ctx.ui.notify(`pi-crust guardrail mode: ${mode}`, "info");
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		if (isToolCallEventType("read", event)) {
			const matched = checkSecretPath(event.input.path, ctx.cwd, config.secretPaths);
			if (matched) {
				if (ctx.hasUI) ctx.ui.notify(`Blocked read of secret path (${matched}): ${event.input.path}`, "warning");
				return { block: true, reason: `Path "${event.input.path}" matches secret protection (${matched})` };
			}
			return undefined;
		}

		if (isToolCallEventType("grep", event) || isToolCallEventType("find", event) || isToolCallEventType("ls", event)) {
			const targetPath = (event.input as { path?: string }).path;
			if (targetPath) {
				const matched = checkSecretPath(targetPath, ctx.cwd, config.secretPaths);
				if (matched) {
					if (ctx.hasUI) ctx.ui.notify(`Blocked search inside secret path (${matched}): ${targetPath}`, "warning");
					return { block: true, reason: `Path "${targetPath}" matches secret protection (${matched})` };
				}
			}
			return undefined;
		}

		if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			const matched = checkProtectedWritePath(
				event.input.path,
				ctx.cwd,
				config.secretPaths,
				config.protectedWritePaths,
			);
			if (matched) {
				if (ctx.hasUI) ctx.ui.notify(`Blocked write to protected path (${matched}): ${event.input.path}`, "warning");
				return { block: true, reason: `Path "${event.input.path}" is protected (${matched})` };
			}

			if (mode === "ask") {
				if (!ctx.hasUI) return { block: true, reason: "Write requires interactive approval in ask mode" };
				const choice = await ctx.ui.select(
					`pi-crust (ask mode) — allow ${event.toolName} on:\n\n  ${event.input.path}`,
					["Allow once", "Allow & switch to guardrails", "Block"],
				);
				if (choice === "Allow & switch to guardrails") {
					mode = "guardrails";
					syncModeStatus(ctx);
					return undefined;
				}
				if (choice !== "Allow once") return { block: true, reason: "Blocked by user (ask mode)" };
			}
			return undefined;
		}

		if (isToolCallEventType("bash", event)) {
			const command = event.input.command;
			const verdict = inspectBashGuardrails(command, ctx.cwd, config, bashRegexes);

			if (verdict.action === "block") {
				if (ctx.hasUI) ctx.ui.notify(verdict.reason, "warning");
				return { block: true, reason: verdict.reason };
			}

			if (verdict.action === "confirm" || mode === "ask") {
				if (!ctx.hasUI) {
					return { block: true, reason: "Command blocked in non-interactive mode (requires confirmation)" };
				}
				const header =
					verdict.action === "confirm"
						? "pi-crust guardrail — potentially destructive command:"
						: "pi-crust (ask mode) — allow bash command:";
				const choice = await ctx.ui.select(`${header}\n\n  ${command}\n\nAllow execution?`, [
					"Allow once",
					"Block",
				]);
				if (choice !== "Allow once") {
					return { block: true, reason: "Blocked by pi-crust guardrail" };
				}
			}
		}

		return undefined;
	});
}
