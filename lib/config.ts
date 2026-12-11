import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type PermissionMode = "guardrails" | "ask";
export type ContextProfile = "default" | "quick128k";

export interface CrustConfig {
	/** Warn user to consider /handoff once context reaches this token count. */
	warnThresholdTokens: number;
	/** Warn user to consider /handoff once context reaches this percentage (0-100). */
	warnThresholdPercent: number;
	/**
	 * Footer "near compact" band and target for Pi `compaction.reserveTokens`
	 * (`contextWindow - compactAt`). Pi owns the actual auto-compact trigger.
	 */
	autoCompactThresholdTokens: number;
	/** Same band as percent of context window (0-100); earlier of token/percent wins. */
	autoCompactThresholdPercent: number;
	/** Directory (relative to cwd or absolute) for YAML session archives. */
	yamlArchiveDir: string;
	/** Maximum characters per turn in YAML archives (0 = unlimited). */
	maxArchiveTurnChars: number;
	/** Guardrail mode: "guardrails" (block secrets/ask destructive) or "ask" (confirm all writes/bash). */
	permissionMode: PermissionMode;
	/** Directory/path segments blocked from write/edit operations. */
	protectedWritePaths: string[];
	/** Secret filename/extension/directory rules blocked from read/write/edit/bash inspection. */
	secretPaths: string[];
	/** Regex pattern sources for dangerous bash commands requiring confirmation. */
	dangerousBashPatterns: string[];
	/** Threshold preset; `quick128k` matches `ai-server mode quick` (131072 + MTP). */
	contextProfile: ContextProfile;
	/** Machine-maintained continuity (inferred from session; you never edit this). */
	autoState: boolean;
	/** Path for auto continuity (default under `.pi-crust/`, safe to gitignore). */
	autoStateFile: string;
	/** Overlay Kalaga `.kala/state.yaml` into compaction hints when present (read-only). */
	preferKalaState: boolean;
	/** Optional: prefill empty composer with last focus (default off — non-blocking). */
	bootFromStateOnSessionStart: boolean;
	/** Fields copied into compaction custom instructions. */
	compactPreserveStateFields: string[];
}

/**
 * Resolves Pi's agent directory. Stock Pi defaults to `~/.pi/agent`; the branded
 * pi-crust launcher sets PI_CRUST_CODING_AGENT_DIR / PI_CODING_AGENT_DIR. Env wins;
 * otherwise detect an existing branded dir, else stock Pi's documented default.
 */
export function resolveAgentDir(homeDir = os.homedir()): string {
	const env = process.env.PI_CODING_AGENT_DIR || process.env.PI_CRUST_CODING_AGENT_DIR;
	if (env) return env;
	const stock = path.join(homeDir, ".pi", "agent");
	const branded = path.join(homeDir, ".pi-crust", "agent");
	if (fs.existsSync(branded) && !fs.existsSync(stock)) return branded;
	return stock;
}

/** Picks the project config dir (`.pi` for stock Pi, `.pi-crust` for branded installs). */
export function resolveProjectDirName(cwd: string, homeDir = os.homedir()): ".pi" | ".pi-crust" {
	const inCrust = fs.existsSync(path.join(cwd, ".pi-crust"));
	const inPi = fs.existsSync(path.join(cwd, ".pi"));
	if (inCrust && !inPi) return ".pi-crust";
	if (inPi && !inCrust) return ".pi";
	return resolveAgentDir(homeDir).split(path.sep).includes(".pi-crust") ? ".pi-crust" : ".pi";
}

const QUICK_128K_THRESHOLDS: Pick<
	CrustConfig,
	"warnThresholdTokens" | "warnThresholdPercent" | "autoCompactThresholdTokens" | "autoCompactThresholdPercent"
> = {
	warnThresholdTokens: 90_000,
	warnThresholdPercent: 68,
	autoCompactThresholdTokens: 110_000,
	autoCompactThresholdPercent: 84,
};

export const DEFAULT_CRUST_CONFIG: CrustConfig = {
	warnThresholdTokens: 60_000,
	warnThresholdPercent: 70,
	autoCompactThresholdTokens: 96_000,
	autoCompactThresholdPercent: 85,
	yamlArchiveDir: ".pi/crust-history",
	maxArchiveTurnChars: 0,
	permissionMode: "guardrails",
	protectedWritePaths: [".git/", "node_modules/"],
	secretPaths: [
		".env",
		"id_rsa",
		"id_ed25519",
		"id_ecdsa",
		".pem",
		".key",
		".p12",
		".pfx",
		".ssh/",
		".git-credentials",
		".smbcredentials",
	],
	dangerousBashPatterns: [
		"\\brm\\s+(-[a-zA-Z]*r[a-zA-Z]*f?|-[a-zA-Z]*f[a-zA-Z]*r|--recursive)\\b",
		"\\bsudo\\b",
		"\\b(chmod|chown)\\b.*\\b777\\b",
		"\\bmkfs(\\.|\\s)",
		"\\bdd\\s+.*\\b(if|of)=",
		"\\b(shutdown|reboot|poweroff)\\b",
		"\\b(curl|wget)\\b[^|]*\\|\\s*(ba|z)?sh\\b",
		"\\bgit\\s+(push\\s+.*(--force|-f\\b)|reset\\s+--hard)\\b",
	],
	contextProfile: "default",
	autoState: true,
	autoStateFile: ".pi/.crust-auto-state.yaml",
	preferKalaState: true,
	bootFromStateOnSessionStart: false,
	compactPreserveStateFields: ["goal", "negative_constraints", "next_step", "done"],
};

function readJsonIfExists(filePath: string): { parsed: Partial<CrustConfig>; error?: string; found: boolean } {
	try {
		if (!fs.existsSync(filePath)) return { parsed: {}, found: false };
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { parsed: {}, error: `${filePath} must be a JSON object`, found: true };
		}
		return { parsed: parsed as Partial<CrustConfig>, found: true };
	} catch (err) {
		return { parsed: {}, error: `${filePath}: ${err instanceof Error ? err.message : String(err)}`, found: true };
	}
}

/** Prefer branded path; fall back to legacy `.pi` locations for one-release compat (reads only). */
function readConfigWithLegacyFallback(
	brandedPath: string,
	legacyPath: string,
): { parsed: Partial<CrustConfig>; error?: string } {
	const branded = readJsonIfExists(brandedPath);
	if (branded.found) return { parsed: branded.parsed, error: branded.error };
	const legacy = readJsonIfExists(legacyPath);
	return { parsed: legacy.parsed, error: legacy.error };
}

/**
 * Loads pi-crust configuration by merging defaults, global user config
 * (<agent-dir>/pi-crust.json), and project config (<cwd>/.pi/pi-crust.json or
 * <cwd>/.pi-crust/pi-crust.json for branded installs). The opposite layout is
 * read as a fallback so both stock Pi and branded pi-crust work unchanged.
 */
export function loadCrustConfig(cwd: string, homeDir = os.homedir()): CrustConfig {
	const agentDir = resolveAgentDir(homeDir);
	const otherAgentDir =
		agentDir.split(path.sep).includes(".pi-crust")
			? path.join(homeDir, ".pi", "agent")
			: path.join(homeDir, ".pi-crust", "agent");
	const projectDirName = resolveProjectDirName(cwd, homeDir);
	const otherProjectDirName = projectDirName === ".pi" ? ".pi-crust" : ".pi";

	const globalCfg = readConfigWithLegacyFallback(
		path.join(agentDir, "pi-crust.json"),
		path.join(otherAgentDir, "pi-crust.json"),
	).parsed;
	const projectCfg = readConfigWithLegacyFallback(
		path.join(cwd, projectDirName, "pi-crust.json"),
		path.join(cwd, otherProjectDirName, "pi-crust.json"),
	).parsed;

	// Path defaults follow the detected layout when the user hasn't set them.
	const layoutDefaults: Partial<CrustConfig> =
		projectDirName === ".pi-crust"
			? { yamlArchiveDir: ".pi-crust/crust-history", autoStateFile: ".pi-crust/.crust-auto-state.yaml" }
			: { yamlArchiveDir: ".pi/crust-history", autoStateFile: ".pi/.crust-auto-state.yaml" };

	const merged: CrustConfig = {
		...DEFAULT_CRUST_CONFIG,
		...layoutDefaults,
		...globalCfg,
		...projectCfg,
		permissionMode:
			(projectCfg.permissionMode ?? globalCfg.permissionMode) === "ask" ? "ask" : "guardrails",
		protectedWritePaths:
			projectCfg.protectedWritePaths ?? globalCfg.protectedWritePaths ?? DEFAULT_CRUST_CONFIG.protectedWritePaths,
		secretPaths: projectCfg.secretPaths ?? globalCfg.secretPaths ?? DEFAULT_CRUST_CONFIG.secretPaths,
		dangerousBashPatterns:
			projectCfg.dangerousBashPatterns ??
			globalCfg.dangerousBashPatterns ??
			DEFAULT_CRUST_CONFIG.dangerousBashPatterns,
		contextProfile: (projectCfg.contextProfile ?? globalCfg.contextProfile ?? DEFAULT_CRUST_CONFIG.contextProfile) as ContextProfile,
		autoState: projectCfg.autoState ?? globalCfg.autoState ?? DEFAULT_CRUST_CONFIG.autoState,
		autoStateFile:
			projectCfg.autoStateFile ??
			globalCfg.autoStateFile ??
			(projectCfg as { stateFile?: string }).stateFile ??
			(globalCfg as { stateFile?: string }).stateFile ??
			layoutDefaults.autoStateFile!,
		preferKalaState: projectCfg.preferKalaState ?? globalCfg.preferKalaState ?? DEFAULT_CRUST_CONFIG.preferKalaState,
		bootFromStateOnSessionStart:
			projectCfg.bootFromStateOnSessionStart ??
			globalCfg.bootFromStateOnSessionStart ??
			DEFAULT_CRUST_CONFIG.bootFromStateOnSessionStart,
		compactPreserveStateFields:
			projectCfg.compactPreserveStateFields ??
			globalCfg.compactPreserveStateFields ??
			DEFAULT_CRUST_CONFIG.compactPreserveStateFields,
	};

	if (merged.contextProfile === "quick128k") {
		return { ...merged, ...QUICK_128K_THRESHOLDS };
	}
	return merged;
}

/** Validates config values and regexes, returning human-readable issue strings. */
export function validateCrustConfig(config: CrustConfig): string[] {
	const issues: string[] = [];
	if (config.warnThresholdTokens <= 0) issues.push("warnThresholdTokens must be > 0");
	if (config.autoCompactThresholdTokens < config.warnThresholdTokens) {
		issues.push("autoCompactThresholdTokens should be >= warnThresholdTokens");
	}
	if (config.warnThresholdPercent <= 0 || config.warnThresholdPercent > 100) {
		issues.push("warnThresholdPercent must be in (0, 100]");
	}
	if (config.autoCompactThresholdPercent < config.warnThresholdPercent || config.autoCompactThresholdPercent > 100) {
		issues.push("autoCompactThresholdPercent must be in [warnThresholdPercent, 100]");
	}
	for (const pattern of config.dangerousBashPatterns) {
		try {
			new RegExp(pattern, "i");
		} catch (err) {
			issues.push(`Invalid dangerousBashPatterns regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return issues;
}

export interface ThresholdStatus {
	level: "ok" | "warn" | "compact";
	tokens: number;
	contextWindow: number;
	percent: number;
}

/** Formats token counts compactly (e.g. 64200 -> "64.2k"). */
export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(tokens);
}

/** Evaluates current context usage against token and percentage thresholds. */
export function evaluateContextThresholds(
	usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined,
	config: CrustConfig,
): ThresholdStatus | undefined {
	if (!usage || usage.tokens === null || usage.contextWindow <= 0) {
		return undefined;
	}

	const tokens = usage.tokens;
	const contextWindow = usage.contextWindow;
	const percent = usage.percent ?? (tokens / contextWindow) * 100;

	if (tokens >= config.autoCompactThresholdTokens || percent >= config.autoCompactThresholdPercent) {
		return { level: "compact", tokens, contextWindow, percent };
	}
	if (tokens >= config.warnThresholdTokens || percent >= config.warnThresholdPercent) {
		return { level: "warn", tokens, contextWindow, percent };
	}
	return { level: "ok", tokens, contextWindow, percent };
}

/**
 * Pi auto-compacts when `tokens > contextWindow - reserveTokens`.
 * Choose reserveTokens so the earlier of crust's token/percent watermarks fires.
 */
export function suggestedPiReserveTokens(
	contextWindow: number,
	config: Pick<CrustConfig, "autoCompactThresholdTokens" | "autoCompactThresholdPercent">,
): number {
	if (contextWindow <= 0) return 0;
	const byPercent = Math.floor((contextWindow * config.autoCompactThresholdPercent) / 100);
	const compactAt = Math.min(config.autoCompactThresholdTokens, byPercent);
	return Math.max(0, contextWindow - compactAt);
}
