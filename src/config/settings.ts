/**
 * MoA (Mixture-of-Agents) configuration for /mf-plan.
 *
 * Persists the last-used mode + model selections so the picker can
 * pre-fill/remember choices across sessions. Purely a UI convenience — the
 * picker is always shown after a plan prompt is submitted, this file never
 * causes it to be skipped.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	AUTO_CLASSIFIER,
	clampCooldownSeconds,
	clampTimeoutMs,
	DEFAULT_CIRCUIT_BREAKER_COOLDOWN_SECONDS,
	DEFAULT_CLASSIFIER_TIMEOUT_MS,
	type JevClassifierConfig,
} from "@underactive/pi-topping-primitives/classifier";
import { defaultThinkingForModel as sharedDefaultThinkingForModel } from "@underactive/pi-topping-primitives/models";
import {
	createSettingsStore,
	sanitize,
	type SettingsChange,
	type SettingsWriteFailure,
	type SettingsWriteResult,
} from "@underactive/pi-topping-primitives/settings";
import {
	isModelRef,
	isThinkingLevel,
	type ModelRef,
	type ThinkingLevel,
} from "../shared/modelRefs.ts";
import { TIERS, type Tier } from "../decision/tiers.ts";
import { MAX_ROSTER_NAME_LENGTH, parseRosters, ROSTER_NAME_PATTERN, type PlanRoster } from "./rosters.ts";

export { thinkingOptionsForModel } from "@underactive/pi-topping-primitives/models";

export type MoaMode = "single" | "moa";

export const MIN_CONCURRENT_AGENTS = 1;
export const MAX_CONCURRENT_AGENTS = 8;
export const DEFAULT_MAX_CONCURRENT_AGENTS = MIN_CONCURRENT_AGENTS;

export const MIN_VERIFICATION_REPAIRS = 0;
export const MAX_VERIFICATION_REPAIRS_LIMIT = 5;
export const DEFAULT_MAX_VERIFICATION_REPAIRS = 2;

/**
 * Sanitize verifier-driven repair rounds: missing or malformed values fall back
 * to the default; finite numbers are rounded and clamped into [0, 5]. Zero
 * disables automatic repair offers after verification gaps.
 */
export function normalizeMaxVerificationRepairs(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_VERIFICATION_REPAIRS;
	return Math.min(MAX_VERIFICATION_REPAIRS_LIMIT, Math.max(MIN_VERIFICATION_REPAIRS, Math.round(value)));
}

/**
 * The one place a loaded/passed concurrency value becomes safe: missing,
 * non-numeric, NaN and infinite values fall back to the default; finite
 * numbers are rounded to an integer and clamped into [MIN, MAX], so a
 * fractional or out-of-range value can never reach the runner.
 */
export function normalizeMaxConcurrentAgents(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_AGENTS;
	return Math.min(MAX_CONCURRENT_AGENTS, Math.max(MIN_CONCURRENT_AGENTS, Math.round(value)));
}

/**
 * The Jev decision classifier: whether it runs, which model answers, its
 * resilience bounds, and which saved roster each tier pre-fills the pre-flight
 * with. The selection and bounds are the shared `JevClassifierConfig` shape
 * routesense persists, so a user can carry a pin between the two.
 */
export interface DecisionConfig extends JevClassifierConfig {
	/** Whether the classifier sizes the pre-flight roster and pre-filters conflicts. Off by default. */
	enabled: boolean;
	/** Classifier provider, or `"auto"` for the first Jev model with credentials. */
	provider: string;
	/** Classifier model id, or `"auto"`. */
	model: string;
	/** Saved roster name the pre-flight is pre-filled with per tier; an unmapped tier leaves the pre-flight unchanged. */
	tierRosters: Partial<Record<Tier, string>>;
}

export function defaultDecisionConfig(): DecisionConfig {
	return {
		enabled: false,
		provider: AUTO_CLASSIFIER,
		model: AUTO_CLASSIFIER,
		timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS,
		circuitBreakerEnabled: true,
		circuitBreakerCooldownSeconds: DEFAULT_CIRCUIT_BREAKER_COOLDOWN_SECONDS,
		tierRosters: {},
	};
}

/**
 * Keep only known tiers mapped to syntactically valid roster names. Whether
 * the roster still exists is decided where the mapping is applied, so a
 * roster deleted later never silently erases its mapping on load.
 */
export function parseTierRosters(value: unknown): Partial<Record<Tier, string>> {
	const mapping: Partial<Record<Tier, string>> = {};
	if (!sanitize.isRecord(value)) return mapping;
	for (const tier of TIERS) {
		const name = value[tier];
		if (typeof name !== "string") continue;
		const trimmed = name.trim();
		if (trimmed.length < 1 || trimmed.length > MAX_ROSTER_NAME_LENGTH || !ROSTER_NAME_PATTERN.test(trimmed)) continue;
		mapping[tier] = trimmed;
	}
	return mapping;
}

/**
 * Field-by-field validation of the `decision` block. A missing or non-object
 * block reads as the defaults (disabled); a half pin — one side missing or
 * either side `"auto"` — reads as auto, matching primitives' `preferredClassifier`.
 */
export function sanitizeDecisionConfig(raw: unknown): DecisionConfig {
	if (!sanitize.isRecord(raw)) return defaultDecisionConfig();
	const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
	const model = typeof raw.model === "string" ? raw.model.trim() : "";
	const pinned = provider !== "" && model !== "" && provider !== AUTO_CLASSIFIER && model !== AUTO_CLASSIFIER;
	return {
		enabled: raw.enabled === true,
		provider: pinned ? provider : AUTO_CLASSIFIER,
		model: pinned ? model : AUTO_CLASSIFIER,
		timeoutMs: clampTimeoutMs(raw.timeoutMs),
		circuitBreakerEnabled: sanitize.booleanOr(raw.circuitBreakerEnabled, true),
		circuitBreakerCooldownSeconds: clampCooldownSeconds(raw.circuitBreakerCooldownSeconds),
		tierRosters: parseTierRosters(raw.tierRosters),
	};
}

/** The classifier picker's value for a decision config: `"auto"` or the pinned `provider/model-id`. */
export function decisionClassifierValue(config: Pick<DecisionConfig, "provider" | "model">): string {
	if (config.provider === AUTO_CLASSIFIER || config.model === AUTO_CLASSIFIER) return AUTO_CLASSIFIER;
	return `${config.provider}/${config.model}`;
}

/**
 * The provider/model pair a picker value stands for. Splits on the first `/`
 * only, because model ids themselves may contain one (`openrouter/typesafe/jev-1.13`).
 */
export function decisionClassifierSelection(value: string): Pick<DecisionConfig, "provider" | "model"> {
	const slash = value.indexOf("/");
	if (value === AUTO_CLASSIFIER || slash <= 0 || slash === value.length - 1) {
		return { provider: AUTO_CLASSIFIER, model: AUTO_CLASSIFIER };
	}
	return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

export interface MoaConfig {
	mode: MoaMode;
	proposers: ModelRef[];
	opinionModels: ModelRef[];
	debateModels: ModelRef[];
	/** Round ceiling for /mf-debate, clamped to the picker's 2–5 range. */
	debateRounds: number;
	/** Child agents allowed to run at once in any fan-out, clamped to 1–8. Defaults to 1 — parallel local agents are unusably slow. */
	maxConcurrentAgents: number;
	/** Verifier-driven repair rounds after implementation, clamped to 0–5. Defaults to 2; 0 disables automatic repairs. */
	maxVerificationRepairs: number;
	synthesizer?: ModelRef;
	implementer?: ModelRef;
	verifier?: ModelRef;
	cheap?: ModelRef;
	/** Last thinking level chosen for a model in the picker, keyed by `modelRefLabel(ref)`. */
	thinkingOverrides: Record<string, ThinkingLevel>;
	/** Named model+thinking rosters loadable wholesale from the picker's Load Roster row. */
	rosters: PlanRoster[];
	/** Auto-accept recommended conflict resolutions without showing the TUI conflict overlay. */
	autoResolveConflicts: boolean;
	/** Use LLM-summarized plan names (true) or random adjective-adjective-noun phrases (false). */
	useSummaryName: boolean;
	/** Hide the phase/model band above the MoA table; the active phase's heading is drawn as its chip instead. Defaults to false. */
	minimalFanoutHeader: boolean;
	/**
	 * Whether the user has been through the setup overlay at least once. Gates the
	 * first `/mf-plan` into setup. Kept here rather than inferred from the agent
	 * files because those always carry a shipped `model:`, so their contents cannot
	 * distinguish a shipped default from a deliberate choice.
	 */
	agentDefaultsConfigured: boolean;
	/** The Jev decision classifier. Disabled by default, so an absent block changes nothing. */
	decision: DecisionConfig;
}

function emptyConfig(): MoaConfig {
	return {
		mode: "single",
		proposers: [],
		opinionModels: [],
		debateModels: [],
		debateRounds: 3,
		maxConcurrentAgents: DEFAULT_MAX_CONCURRENT_AGENTS,
		maxVerificationRepairs: DEFAULT_MAX_VERIFICATION_REPAIRS,
		synthesizer: undefined,
		implementer: undefined,
		verifier: undefined,
		cheap: undefined,
		thinkingOverrides: {},
		rosters: [],
		autoResolveConflicts: false,
		useSummaryName: true,
		minimalFanoutHeader: false,
		agentDefaultsConfigured: false,
		decision: defaultDecisionConfig(),
	};
}

/** Persistent MoA settings, colocated with pi's user-level settings rather than generated plans. */
export function moaSettingsPath(): string {
	return join(getAgentDir(), "mf-plan", "settings.json");
}

/** Field-by-field validation; a missing or non-object file reads as the defaults. */
function sanitizeMoaConfig(raw: unknown): MoaConfig {
	if (raw === undefined || !sanitize.isRecord(raw)) return emptyConfig();
	const parsed = raw as Partial<MoaConfig>;
	const proposers = Array.isArray(parsed.proposers)
		? parsed.proposers.filter(isModelRef)
		: [];
	const opinionModels = Array.isArray(parsed.opinionModels)
		? parsed.opinionModels.filter(isModelRef)
		: [];
	const debateModels = Array.isArray(parsed.debateModels)
		? parsed.debateModels.filter(isModelRef)
		: [];
	const debateRounds = typeof parsed.debateRounds === "number" && Number.isFinite(parsed.debateRounds)
		? Math.min(5, Math.max(2, Math.round(parsed.debateRounds)))
		: 3;
	const maxConcurrentAgents = normalizeMaxConcurrentAgents(parsed.maxConcurrentAgents);
	const maxVerificationRepairs = normalizeMaxVerificationRepairs(parsed.maxVerificationRepairs);
	const synthesizer = isModelRef(parsed.synthesizer) ? parsed.synthesizer : undefined;
	const implementer = isModelRef(parsed.implementer) ? parsed.implementer : undefined;
	const verifier = isModelRef(parsed.verifier) ? parsed.verifier : undefined;
	const cheap = isModelRef(parsed.cheap) ? parsed.cheap : undefined;
	const mode: MoaMode = parsed.mode === "moa" ? "moa" : "single";

	const thinkingOverrides: Record<string, ThinkingLevel> = {};
	if (parsed.thinkingOverrides && typeof parsed.thinkingOverrides === "object") {
		for (const [key, value] of Object.entries(parsed.thinkingOverrides)) {
			if (typeof value === "string" && isThinkingLevel(value)) thinkingOverrides[key] = value;
		}
	}

	const autoResolveConflicts = typeof parsed.autoResolveConflicts === "boolean"
		? parsed.autoResolveConflicts
		: false;

	const useSummaryName = typeof parsed.useSummaryName === "boolean"
		? parsed.useSummaryName
		: true;

	const minimalFanoutHeader = parsed.minimalFanoutHeader === true;

	const agentDefaultsConfigured = parsed.agentDefaultsConfigured === true;
	const rosters = parseRosters(parsed.rosters);
	const decision = sanitizeDecisionConfig(parsed.decision);

	return { mode, proposers, opinionModels, debateModels, debateRounds, maxConcurrentAgents, maxVerificationRepairs, synthesizer, implementer, verifier, cheap, thinkingOverrides, rosters, autoResolveConflicts, useSummaryName, minimalFanoutHeader, agentDefaultsConfigured, decision };
}

const moaStore = createSettingsStore<MoaConfig>({
	path: moaSettingsPath,
	codec: {
		sanitize: sanitizeMoaConfig,
		serialize: (config) => `${JSON.stringify(config, null, "\t")}\n`,
	},
});

/** A missing, unreadable or corrupt file reads as the defaults. Never throws, never prints. */
export function loadMoaConfig(): MoaConfig {
	return moaStore.read();
}

/** Whole-config write. Prefer `updateMoaConfig` for anything that starts from a loaded config. */
export function saveMoaConfig(config: MoaConfig): SettingsWriteResult<MoaConfig> {
	return moaStore.write(config);
}

/**
 * Locked read-modify-write: `change` sees the file as it is now, so two sessions saving
 * different fields both land. Refuses to overwrite a file that is not valid JSON.
 */
export function updateMoaConfig(change: SettingsChange<MoaConfig>): SettingsWriteResult<MoaConfig> {
	return moaStore.update(change);
}

/** Notification text for a failed save. */
export function moaSaveFailureMessage(result: SettingsWriteFailure): string {
	return `Could not save MoA settings: ${result.message}`;
}

export function moaSettingsExist(): boolean {
	return existsSync(moaSettingsPath());
}

/** Selects a model's saved level, the current level, or a sensible default in that order. */
export function defaultThinkingForModel(
	key: string,
	config: MoaConfig,
	currentLevel: ThinkingLevel,
	registryLevels: readonly ThinkingLevel[],
): ThinkingLevel {
	return sharedDefaultThinkingForModel(key, config.thinkingOverrides, currentLevel, registryLevels);
}
