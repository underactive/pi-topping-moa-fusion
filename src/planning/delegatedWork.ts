/**
 * The names and receipt/notice fields below mirror pi-subagents' documented
 * tool contract: async `subagent` receipts expose `details.asyncId`, while
 * `subagent-notify` custom messages expose completed `details.runs` entries.
 */
export const SUBAGENT_TOOL_NAME = "subagent";
export const SUBAGENT_NOTIFY_CUSTOM_TYPE = "subagent-notify";

export interface CustomMessageLike {
	role?: unknown;
	customType?: unknown;
	details?: unknown;
}

export interface BranchEntryLike {
	type: string;
	customType?: string;
	details?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonemptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** Extract the async run id from a pi-subagents background-launch receipt. */
export function asyncLaunchIds(toolName: string, result: unknown, isError: boolean): string[] {
	if (toolName !== SUBAGENT_TOOL_NAME || isError || !isRecord(result) || !isRecord(result.details)) return [];
	const details = result.details;
	if (details.mode === "management" || !Array.isArray(details.results) || details.results.length !== 0) return [];
	const id = nonemptyString(details.asyncId) ?? nonemptyString(details.runId);
	return id ? [id] : [];
}

/** Extract every completed run id from a pi-subagents completion notice. */
export function completedRunIds(message: CustomMessageLike): string[] {
	if (message.role !== "custom" || message.customType !== SUBAGENT_NOTIFY_CUSTOM_TYPE || !isRecord(message.details)) return [];
	const runs = message.details.runs;
	if (!Array.isArray(runs)) return [];
	const ids = new Set<string>();
	for (const run of runs) {
		if (!isRecord(run)) continue;
		const runId = nonemptyString(run.runId);
		const workflowRunId = nonemptyString(run.workflowRunId);
		if (runId) ids.add(runId);
		if (workflowRunId) ids.add(workflowRunId);
	}
	return [...ids];
}

/** Track async subagent runs until their completion notice reaches the transcript. */
export class DelegatedWorkTracker {
	private readonly runIds = new Set<string>();

	noteLaunch(ids: readonly string[]): void {
		for (const id of ids) if (nonemptyString(id)) this.runIds.add(id);
	}

	noteMessage(message: CustomMessageLike): void {
		for (const id of completedRunIds(message)) this.runIds.delete(id);
	}

	/**
	 * Session branch notices can be appended by pi without a matching message_end
	 * callback; reconcile them before making a settle decision.
	 */
	reconcile(branchEntries: readonly BranchEntryLike[]): void {
		for (const candidate of branchEntries as readonly unknown[]) {
			if (!isRecord(candidate) || candidate.type !== "custom_message") continue;
			this.noteMessage({ role: "custom", customType: candidate.customType, details: candidate.details });
		}
	}

	outstanding(): string[] {
		return [...this.runIds];
	}

	reset(): void {
		this.runIds.clear();
	}
}
