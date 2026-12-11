import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type CrustConfig,
	loadCrustConfig,
	resolveAgentDir,
	suggestedPiReserveTokens,
	validateCrustConfig,
} from "./config.ts";
import { readAutoState, resolveAutoStateFilePath } from "./handoff-state.ts";

/** Assumed local qwen context window when aligning Pi reserveTokens (mode quick). */
const DOCTOR_ASSUMED_CONTEXT_WINDOW = 131_072;

export interface DoctorCheck {
	name: string;
	status: "ok" | "warn" | "fail";
	detail: string;
}

export interface DoctorReport {
	ok: boolean;
	checks: DoctorCheck[];
}

async function probeEndpoint(baseUrl: string, timeoutMs = 1500): Promise<{ ok: boolean; detail: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const target = `${baseUrl.replace(/\/+$/, "")}/models`;
		const res = await fetch(target, { signal: controller.signal });
		return res.ok
			? { ok: true, detail: `reachable (${res.status}) at ${target}` }
			: { ok: false, detail: `HTTP ${res.status} from ${target}` };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return { ok: false, detail: `unreachable at ${baseUrl} (${msg})` };
	} finally {
		clearTimeout(timer);
	}
}

/** Runs non-destructive diagnostics on runtime, config, models.json, endpoints, and archive dir. */
export async function runCrustDoctor(options: {
	cwd: string;
	agentDir?: string;
	homeDir?: string;
	probeEndpoints?: boolean;
}): Promise<DoctorReport> {
	const homeDir = options.homeDir ?? os.homedir();
	const agentDir = options.agentDir ?? resolveAgentDir(homeDir);
	const checks: DoctorCheck[] = [];

	// 1. Node runtime check (>= 22.19.0)
	const [major, minor] = process.versions.node.split(".").map(Number);
	const nodeOk = major > 22 || (major === 22 && minor >= 19);
	checks.push({
		name: "node-version",
		status: nodeOk ? "ok" : "fail",
		detail: `Node ${process.versions.node} (requires >=22.19.0)`,
	});

	// 2. Config validation
	const cfg = loadCrustConfig(options.cwd, homeDir);
	const cfgIssues = validateCrustConfig(cfg);
	checks.push({
		name: "crust-config",
		status: cfgIssues.length === 0 ? "ok" : "fail",
		detail:
			cfgIssues.length === 0
				? `valid (profile=${cfg.contextProfile}, mode=${cfg.permissionMode}, warn=${cfg.warnThresholdTokens}/${cfg.warnThresholdPercent}%, compact=${cfg.autoCompactThresholdTokens}/${cfg.autoCompactThresholdPercent}%)`
				: cfgIssues.join("; "),
	});

	if (cfg.autoState) {
		const statePath = resolveAutoStateFilePath(options.cwd, cfg);
		try {
			fs.mkdirSync(path.dirname(statePath), { recursive: true });
			fs.accessSync(path.dirname(statePath), fs.constants.W_OK);
			const loaded = readAutoState(options.cwd, cfg);
			checks.push({
				name: "auto-continuity",
				status: "ok",
				detail: loaded
					? `writable (${statePath}; updated in background after turns)`
					: `writable (${statePath}; file appears after your first Pi turn)`,
			});
		} catch (err) {
			checks.push({
				name: "auto-continuity",
				status: "fail",
				detail: `cannot write ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	// 3. models.json check + optional local endpoint probe
	const modelsPath = path.join(agentDir, "models.json");
	if (!fs.existsSync(modelsPath)) {
		checks.push({
			name: "models-json",
			status: "warn",
			detail: `missing at ${modelsPath} (copy config/models.ai-server.example.json)`,
		});
	} else {
		try {
			const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
				providers?: Record<string, { baseUrl?: string }>;
			};
			const providers = parsed.providers ?? {};
			const names = Object.keys(providers);
			checks.push({
				name: "models-json",
				status: names.length > 0 ? "ok" : "warn",
				detail: `valid (${names.length} providers: ${names.join(", ") || "none"})`,
			});

			if (options.probeEndpoints !== false) {
				for (const [name, p] of Object.entries(providers)) {
					if (!p.baseUrl || !/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(p.baseUrl)) continue;
					const probe = await probeEndpoint(p.baseUrl);
					checks.push({
						name: `endpoint:${name}`,
						status: probe.ok ? "ok" : "warn",
						detail: probe.detail,
					});
				}
			}
		} catch (err) {
			checks.push({
				name: "models-json",
				status: "fail",
				detail: `invalid JSON at ${modelsPath}: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	// 4. Archive dir writability
	const archivePath = path.isAbsolute(cfg.yamlArchiveDir)
		? cfg.yamlArchiveDir
		: path.join(options.cwd, cfg.yamlArchiveDir);
	try {
		fs.mkdirSync(archivePath, { recursive: true });
		fs.accessSync(archivePath, fs.constants.W_OK);
		checks.push({ name: "yaml-archive-dir", status: "ok", detail: `writable (${archivePath})` });
	} catch (err) {
		checks.push({
			name: "yaml-archive-dir",
			status: "fail",
			detail: `not writable (${archivePath}): ${err instanceof Error ? err.message : String(err)}`,
		});
	}

	// 5. Pi owns auto-compact via compaction.reserveTokens — align with crust watermarks
	const settingsPath = path.join(agentDir, "settings.json");
	const suggestedReserve = suggestedPiReserveTokens(DOCTOR_ASSUMED_CONTEXT_WINDOW, cfg);
	if (!fs.existsSync(settingsPath)) {
		checks.push({
			name: "pi-compaction",
			status: "warn",
			detail: `missing ${settingsPath}; set compaction.reserveTokens=${suggestedReserve} for ${DOCTOR_ASSUMED_CONTEXT_WINDOW} ctx (crust no longer calls ctx.compact)`,
		});
	} else {
		try {
			const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
				compaction?: { enabled?: boolean; reserveTokens?: number };
			};
			const enabled = settings.compaction?.enabled !== false;
			const reserve = settings.compaction?.reserveTokens;
			if (!enabled) {
				checks.push({
					name: "pi-compaction",
					status: "warn",
					detail: "compaction.enabled=false in settings.json; crust footer will not trigger compact",
				});
			} else if (typeof reserve !== "number") {
				checks.push({
					name: "pi-compaction",
					status: "warn",
					detail: `compaction.reserveTokens unset (Pi default 16384 ≈ compact at ~115k on 131k). Suggested ${suggestedReserve} to match crust autoCompact thresholds`,
				});
			} else if (Math.abs(reserve - suggestedReserve) > 4096) {
				checks.push({
					name: "pi-compaction",
					status: "warn",
					detail: `compaction.reserveTokens=${reserve}; suggested ${suggestedReserve} for ${DOCTOR_ASSUMED_CONTEXT_WINDOW} ctx vs crust compact@${cfg.autoCompactThresholdTokens}/${cfg.autoCompactThresholdPercent}%`,
				});
			} else {
				checks.push({
					name: "pi-compaction",
					status: "ok",
					detail: `reserveTokens=${reserve} (~compact when tokens > ${DOCTOR_ASSUMED_CONTEXT_WINDOW - reserve}; Pi continues mid-run)`,
				});
			}
		} catch (err) {
			checks.push({
				name: "pi-compaction",
				status: "warn",
				detail: `could not read ${settingsPath}: ${err instanceof Error ? err.message : String(err)}`,
			});
		}
	}

	return {
		ok: checks.every((c) => c.status !== "fail"),
		checks,
	};
}

/** Formats a DoctorReport for CLI or TUI display. */
export function formatDoctorReport(report: DoctorReport): string {
	const icon = { ok: "✓", warn: "⚠", fail: "✗" } as const;
	const lines = report.checks.map((c) => `${icon[c.status]} [${c.name}] ${c.detail}`);
	return `pi-crust doctor (${report.ok ? "healthy" : "issues found"}):\n${lines.join("\n")}`;
}

/** Registers the `/crust-doctor` slash command and `--crust-doctor` startup flag inside Pi. */
export function registerDoctor(pi: ExtensionAPI, _config: CrustConfig): void {
	pi.registerCommand("crust-doctor", {
		description: "Verify pi-crust config, models.json, archive dir, and local endpoints",
		handler: async (_args, ctx) => {
			const report = await runCrustDoctor({ cwd: ctx.cwd });
			ctx.ui.notify(formatDoctorReport(report), report.ok ? "info" : "error");
		},
	});

	pi.registerFlag("crust-doctor", {
		description: "Run pi-crust diagnostics at startup and exit-style notify the report",
		type: "boolean",
		default: false,
	});

	pi.on("session_start", async (_event, ctx) => {
		if (pi.getFlag("crust-doctor") !== true) return;
		const report = await runCrustDoctor({ cwd: ctx.cwd });
		const text = formatDoctorReport(report);
		if (ctx.hasUI) {
			// Interactive: notify and continue the session.
			ctx.ui.notify(text, report.ok ? "info" : "error");
			return;
		}
		// Non-interactive (print/JSON/RPC-less): match the wrapper CLI semantics — report and exit.
		console.log(text);
		process.exit(report.ok ? 0 : 1);
	});
}
