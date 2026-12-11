export interface PlanStep {
	step: number;
	text: string;
	completed: boolean;
}

const DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
	/\b(rm|rmdir|mv|cp|mkdir|touch|chmod|chown|chgrp|ln|tee|truncate|dd|shred|install)\b/i,
	/\bfind\b.*\s-(delete|exec|execdir|ok|okdir)\b/i,
	/(^|[^<])>(?!>)/,
	/>>/,
	/\$\(/,
	/`/,
	/\b(npm|pnpm|yarn|bun)\s+(install|i|add|remove|uninstall|update|ci|link|publish)\b/i,
	/\b(pip|pip3|uv)\s+(install|uninstall)\b/i,
	/\b(apt|apt-get|brew)\s+(install|remove|purge|update|upgrade)\b/i,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|cherry-pick|revert|tag|init|clone|stash)\b/i,
	/\bsed\s+(-[a-zA-Z]*i|--in-place)\b/i,
	/\b(sudo|su|kill|pkill|killall|reboot|shutdown|poweroff)\b/i,
	/\b(systemctl|service)\s+.*\b(start|stop|restart|enable|disable)\b/i,
	/\b(vim?|nano|emacs|code|subl)\b/i,
];

const SAFE_PREFIX_PATTERNS: readonly RegExp[] = [
	/^\s*(cat|head|tail|less|more|bat)\b/,
	/^\s*(grep|rg|egrep|fgrep|find|fd|ls|eza|tree|pwd|stat|file|wc|sort|uniq|diff|du|df)\b/,
	/^\s*(echo|printf|which|whereis|type|env|printenv|uname|whoami|id|date|uptime|ps|free)\b/,
	/^\s*(jq|awk|sed\s+-n)\b/,
	/^\s*git\s+(status|log|diff|show|branch|remote|ls-files|ls-tree|rev-parse|config\s+--get)\b/i,
	/^\s*(npm|pnpm|yarn)\s+(list|ls|view|info|search|outdated|audit)\b/i,
	/^\s*(node|python|python3|rustc|cargo|go)\s+--version\b/i,
];

/** Returns true only when a bash command starts with an allowlisted read-only command and has no mutating constructs. */
export function isSafeReadOnlyCommand(command: string): boolean {
	if (DESTRUCTIVE_PATTERNS.some((re) => re.test(command))) return false;
	return SAFE_PREFIX_PATTERNS.some((re) => re.test(command));
}

function cleanStepText(raw: string): string {
	const cleaned = raw
		.replace(/\*{1,2}([^*]+)\*{1,2}/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.length > 0 ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : cleaned;
}

/** Extracts numbered steps following the last "Plan:" header in an assistant message. */
export function extractPlanSteps(message: string): PlanStep[] {
	const headers = [...message.matchAll(/\*{0,2}Plan:\*{0,2}\s*\n/gi)];
	if (headers.length === 0) return [];
	const lastHeader = headers[headers.length - 1];
	const section = message.slice((lastHeader.index ?? 0) + lastHeader[0].length);

	const steps: PlanStep[] = [];
	for (const match of section.matchAll(/^\s*(\d+)[.)]\s+(.+)$/gm)) {
		const raw = match[2].trim().replace(/\*{1,2}$/, "").trim();
		if (raw.length <= 3 || raw.startsWith("/") || raw.startsWith("-")) continue;
		const text = cleanStepText(raw);
		if (text.length > 3) {
			steps.push({ step: steps.length + 1, text, completed: false });
		}
	}
	return steps;
}

/** Marks steps completed when `[DONE:n]` markers appear in assistant text. */
export function markDoneSteps(message: string, steps: PlanStep[]): number {
	let updated = 0;
	for (const match of message.matchAll(/\[DONE\s*:?\s*(\d+)\]/gi)) {
		const num = Number(match[1]);
		const target = steps.find((s) => s.step === num);
		if (target && !target.completed) {
			target.completed = true;
			updated++;
		}
	}
	return updated;
}

/** Returns true when a message declares all plan steps complete. */
export function allPlanStepsComplete(message: string): boolean {
	return /\ball\s+steps\s+(?:are\s+)?complete[d]?\b/i.test(message);
}
