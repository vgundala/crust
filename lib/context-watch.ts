import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type CrustConfig, evaluateContextThresholds, formatTokens } from "./config.ts";

const STATUS_KEY = "pi-crust";

/**
 * Monitors live context token burn, renders a persistent footer badge, and notifies
 * when /handoff is recommended. Auto-compact itself is owned by Pi (`compaction.reserveTokens`);
 * crust only archives YAML + continuity via `session_before_compact`.
 */
export function registerContextWatch(pi: ExtensionAPI, config: CrustConfig): void {
	let warnedThisSpan = false;
	let compactSoonNotified = false;

	const updateStatusAndCheckThresholds = (ctx: ExtensionContext, allowActions: boolean) => {
		const status = evaluateContextThresholds(ctx.getContextUsage(), config);
		if (!status) {
			if (ctx.hasUI) {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", "crust: ready"));
			}
			return;
		}

		const label = `${formatTokens(status.tokens)}/${formatTokens(status.contextWindow)} (${status.percent.toFixed(0)}%)`;

		if (ctx.hasUI) {
			if (status.level === "compact") {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("error", `crust: ${label} — near compact`));
			} else if (status.level === "warn") {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("warning", `crust: ${label} — /handoff soon`));
			} else {
				ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", `crust: ${label}`));
			}
		}

		if (!allowActions) return;

		if (status.level === "warn" && !warnedThisSpan) {
			warnedThisSpan = true;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Context at ${label}. Pi will auto-compact soon (mid-run continues); use /handoff only for a fresh session.`,
					"warning",
				);
			}
		}

		if (status.level === "compact" && !compactSoonNotified) {
			compactSoonNotified = true;
			if (ctx.hasUI) {
				ctx.ui.notify(
					`Context at ${label}. Waiting on Pi native compact (continues the run); YAML archives on compact.`,
					"info",
				);
			}
		}
	};

	pi.on("session_start", (_event, ctx) => {
		warnedThisSpan = false;
		compactSoonNotified = false;
		updateStatusAndCheckThresholds(ctx, false);
	});

	pi.on("session_compact", (_event, ctx) => {
		warnedThisSpan = false;
		compactSoonNotified = false;
		updateStatusAndCheckThresholds(ctx, false);
		if (ctx.hasUI) {
			ctx.ui.notify("Compaction complete (YAML history saved if archive succeeded).", "info");
		}
	});

	pi.on("turn_end", (_event, ctx) => {
		updateStatusAndCheckThresholds(ctx, ctx.hasUI);
	});

	pi.on("agent_end", (_event, ctx) => {
		// Headless: still refresh footer-less warn bookkeeping when usage crosses bands.
		updateStatusAndCheckThresholds(ctx, !ctx.hasUI);
	});
}
