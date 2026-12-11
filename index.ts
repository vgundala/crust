import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadCrustConfig } from "./lib/config.ts";
import { registerGuardrails } from "./lib/guardrails.ts";
import { registerContextWatch } from "./lib/context-watch.ts";
import { registerArchiveAndHandoff } from "./lib/archive-and-handoff.ts";
import { registerPlanMode } from "./lib/plan-mode.ts";
import { registerDoctor } from "./lib/doctor.ts";
import { registerHandoffState } from "./lib/handoff-state.ts";

/**
 * pi-crust feature entrypoint: guardrails, plan mode, live context-burn warnings,
 * auto-YAML archiving on compaction, /handoff, and /crust-doctor — keeps the lean system prompt.
 */
export default function piCrustExtension(pi: ExtensionAPI): void {
	const config = loadCrustConfig(process.cwd());
	registerGuardrails(pi, config);
	registerPlanMode(pi);
	registerContextWatch(pi, config);
	registerArchiveAndHandoff(pi, config);
	registerHandoffState(pi, config);
	registerDoctor(pi, config);
}
