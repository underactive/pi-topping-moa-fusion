export {
	isModelRef,
	isThinkingLevel,
	modelRefLabel,
	parseRef,
	shortModelName,
	THINKING_LEVELS,
	type ModelRef,
	type ThinkingLevel,
} from "@underactive/pi-topping-primitives/models";

export type SendUserMessageOptions = { deliverAs?: "steer" | "followUp"; triggerTurn?: boolean };
export const TRIGGER_TURN: SendUserMessageOptions = { triggerTurn: true };
export const FOLLOW_UP: SendUserMessageOptions = { deliverAs: "followUp" };

/** Trigger a fresh turn only when idle; otherwise queue the kickoff after the active turn. */
export function kickoffDelivery(ctx: { isIdle?: () => boolean }): SendUserMessageOptions {
	return ctx.isIdle?.() === false ? FOLLOW_UP : TRIGGER_TURN;
}

/**
 * Anonymous slot label substituted for the real `modelRefLabel(ref)` in the
 * synthesizer's input ONLY. Blinding prevents the synthesizer from favoring a
 * proposal because of which model family/provider wrote it (self-preference
 * bias), so proposals are judged purely on merit.
 *
 * The synthesizer's plan body refers to proposers as `Proposer 1`, `Proposer 2`,
 * … which the user maps by index to the picker's `Proposer N` slot labels and
 * the plan-review overlay's `P1`/`P2`/`P3` title-bar row (both render the real
 * `ModelRef` from `MfPlanInfo`). If the picker's slot labeling ever changes,
 * keep this in sync so the body↔overlay mapping stays correct by construction.
 */
export function proposerBlindedLabel(slotIndex: number): string {
	return `Proposer ${slotIndex + 1}`;
}
