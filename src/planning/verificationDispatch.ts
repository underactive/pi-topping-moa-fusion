import { implementationTurnFailed } from "../moa/implementationRetry.ts";

export type VerificationDeferralReason = "delegated-work" | "queued-messages";
export type VerificationSkipReason =
	| "not-implementation"
	| "cancelled"
	| "turn-failed"
	| "tool-stop"
	| "no-handoff"
	| "no-verifier";

export type SettleDecision =
	| { action: "verify" }
	| { action: "defer"; reason: "delegated-work"; outstanding: number }
	| { action: "defer"; reason: "queued-messages" }
	| { action: "skip"; reason: VerificationSkipReason };

export interface SettleVerificationInput {
	implementationTurns: number;
	stopReason: string | undefined;
	hasHandoff: boolean;
	hasVerifier: boolean;
	outstandingDelegatedRuns: number;
	outcome?: string;
	pendingMessages?: number;
	aborted?: boolean;
}

/**
 * Decide whether a settled implementation should be verified, deferred, or
 * ignored. The dispatch checks intentionally retain their historical order;
 * delegated and queued work are the only new vetoes.
 */
export function decideSettleVerification(input: SettleVerificationInput): SettleDecision {
	if (input.implementationTurns === 0) return { action: "skip", reason: "not-implementation" };
	if (input.aborted || input.outcome === "aborted" || input.stopReason === "aborted") {
		return { action: "skip", reason: "cancelled" };
	}
	if (implementationTurnFailed(input.stopReason) || input.outcome === "error") {
		return { action: "skip", reason: "turn-failed" };
	}
	if (input.stopReason === "toolUse") return { action: "skip", reason: "tool-stop" };
	if (!input.hasHandoff) return { action: "skip", reason: "no-handoff" };
	if (!input.hasVerifier) return { action: "skip", reason: "no-verifier" };
	if (input.outstandingDelegatedRuns > 0) {
		return { action: "defer", reason: "delegated-work", outstanding: input.outstandingDelegatedRuns };
	}
	if ((input.pendingMessages ?? 0) > 0) return { action: "defer", reason: "queued-messages" };
	return { action: "verify" };
}
