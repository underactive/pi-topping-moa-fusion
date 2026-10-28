/**
 * The decision gate: the one place that turns the MoA settings `decision`
 * block and pi's model registry into a Jev classifier call, with the circuit
 * breaker that keeps a dead classifier off the plan flow's critical path.
 *
 * Contract:
 * - Every failure is a normal outcome. `undefined` from `classifyPlanTier` and
 *   `classifyConflictMateriality` means "no verdict": the feature is off, pi
 *   serves no classifier models, no Jev model has credentials, the circuit is
 *   open, or the call timed out, was aborted or errored. Callers then behave
 *   exactly as they did before the classifier existed.
 * - One breaker per gate, shared by both decision points, so a timeout seen
 *   while sizing the roster also spares the conflict overlay the wait. The
 *   semantics are LiteLLM's (primitives `CircuitBreaker`): a recognised
 *   timeout opens the circuit for the configured cooldown, one probe is
 *   admitted afterwards, and non-timeout errors never open it.
 * - Registry access is feature-detected at runtime: a pi too old to serve
 *   classifier models, or a test stub without the classifier surface, reads
 *   as "no registry" rather than throwing.
 * - Nothing here is agentic. The classifier sees the plan request text and
 *   the parsed conflicts — never the repository.
 */

import type { ClassifierContext } from "@earendil-works/pi-ai";
import {
	type BreakerState,
	type ClassificationFailureKind,
	type ClassifierCatalog,
	type ClassifyRegistry,
	type JevModel,
	type JevRegistry,
	CircuitBreaker,
	DEFAULT_CIRCUIT_BREAKER_COOLDOWN_SECONDS,
	choiceAnswer,
	modelName,
	preferredClassifier,
	runClassification,
	selectJevModel,
	type Answers,
} from "@underactive/pi-topping-primitives/classifier";
import type { DecisionConfig } from "../config/settings.ts";
import type { Conflict } from "../moa/conflicts.ts";
import { materialityContext, readMateriality, type Materiality } from "./materiality.ts";
import { isTier, planTierContext, TIER_QUESTION, type Tier } from "./tiers.ts";

/** The registry slice a decision and its settings row need. Pi's `ModelRegistry` satisfies it as-is. */
export type DecisionRegistry = JevRegistry & ClassifyRegistry & ClassifierCatalog;

/**
 * The registry when it has the classifier surface, else undefined. The type
 * promises the methods; a pi older than classifier support does not deliver
 * them, and neither do the model-only stubs the picker tests use.
 */
export function decisionRegistry(candidate: unknown): DecisionRegistry | undefined {
	if (typeof candidate !== "object" || candidate === null) return undefined;
	const registry = candidate as Partial<Record<keyof DecisionRegistry, unknown>>;
	return typeof registry.findOfType === "function"
		&& typeof registry.getModelsOfType === "function"
		&& typeof registry.getProviderAuthStatus === "function"
		&& typeof registry.classify === "function"
		? (candidate as DecisionRegistry)
		: undefined;
}

/** The classifier a decision would use, or undefined when the feature is off or no Jev model has credentials. */
export function resolveDecisionModel(registry: unknown, config: DecisionConfig): JevModel | undefined {
	if (!config.enabled) return undefined;
	const usable = decisionRegistry(registry);
	if (!usable) return undefined;
	return selectJevModel(usable, preferredClassifier(config));
}

export interface DecisionDeps {
	registry: unknown;
	config: DecisionConfig;
	signal?: AbortSignal;
	/** Injected clock for the breaker and latency; defaults to `Date.now`. */
	now?: () => number;
}

/** Why a decision produced no answers without a classifier call being attempted. */
export type DecisionSkip = "disabled" | "no-registry" | "no-model" | "circuit-open";

export type DecisionOutcome =
	| { ok: true; answers: Answers; model: string; latencyMs: number; cost: number }
	| { ok: false; reason: DecisionSkip | ClassificationFailureKind; detail?: string; model?: string };

/** Owns the circuit breaker; every decision point in a process shares one gate. */
export class DecisionGate {
	readonly #breaker: CircuitBreaker;
	#cooldownMs = DEFAULT_CIRCUIT_BREAKER_COOLDOWN_SECONDS * 1000;

	constructor(now: () => number = Date.now) {
		this.#breaker = new CircuitBreaker(() => this.#cooldownMs, now);
	}

	breakerState(): BreakerState {
		return this.#breaker.state();
	}

	/** How many times a timeout has opened the circuit since the last reset. */
	get opens(): number {
		return this.#breaker.opens;
	}

	reset(): void {
		this.#breaker.reset();
	}

	/** One classification, or the reason there was none. Never rejects. */
	async classify(deps: DecisionDeps, context: ClassifierContext): Promise<DecisionOutcome> {
		const { config } = deps;
		if (!config.enabled) return { ok: false, reason: "disabled" };
		const registry = decisionRegistry(deps.registry);
		if (!registry) return { ok: false, reason: "no-registry" };
		const model = selectJevModel(registry, preferredClassifier(config));
		if (!model) return { ok: false, reason: "no-model" };
		this.#cooldownMs = config.circuitBreakerCooldownSeconds * 1000;
		if (config.circuitBreakerEnabled && !this.#breaker.allow()) {
			return { ok: false, reason: "circuit-open", model: modelName(model) };
		}
		const outcome = await runClassification(registry, model, context, {
			signal: deps.signal,
			timeoutMs: config.timeoutMs,
			...(deps.now ? { now: deps.now } : {}),
		});
		if (!outcome.ok) {
			if (outcome.kind === "timeout") this.#breaker.recordTimeout();
			else this.#breaker.recordFailure();
			return { ok: false, reason: outcome.kind, detail: outcome.reason, model: outcome.model };
		}
		this.#breaker.recordSuccess();
		return { ok: true, answers: outcome.answers, model: outcome.model, latencyMs: outcome.latencyMs, cost: outcome.cost };
	}
}

/** The process-wide gate: the pre-flight and the conflict overlay share its breaker. */
export const decisionGate = new DecisionGate();

export interface TierVerdict {
	tier: Tier;
	confidence: number;
	probabilities: Record<string, number>;
	model: string;
	latencyMs: number;
}

/** The plan request's tier, or undefined for any reason the gate has none or the answer is not a known tier. */
export async function classifyPlanTier(
	deps: DecisionDeps,
	prompt: string,
	gate: DecisionGate = decisionGate,
): Promise<TierVerdict | undefined> {
	const outcome = await gate.classify(deps, planTierContext(prompt));
	if (!outcome.ok) return undefined;
	const answer = choiceAnswer(outcome.answers, TIER_QUESTION);
	if (!answer || !isTier(answer.choice)) return undefined;
	return {
		tier: answer.choice,
		confidence: answer.confidence,
		probabilities: answer.probabilities,
		model: outcome.model,
		latencyMs: outcome.latencyMs,
	};
}

/**
 * Each conflict's materiality by id, or undefined when the gate produced no
 * verdict — in which case every conflict stays a user decision.
 */
export async function classifyConflictMateriality(
	deps: DecisionDeps,
	conflicts: readonly Conflict[],
	planRequest?: string,
	gate: DecisionGate = decisionGate,
): Promise<Map<string, Materiality> | undefined> {
	if (conflicts.length === 0) return new Map();
	const outcome = await gate.classify(deps, materialityContext(conflicts, planRequest));
	if (!outcome.ok) return undefined;
	return readMateriality(outcome.answers, conflicts);
}
