import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, Key, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import * as path from "node:path";

import { installShippedAgents, shippedAgentsDir, withAuthoritativeMoaAgents } from "../../agents/authoritative.ts";
import { loadMoaConfig } from "../../config/settings.ts";
import { discoverAgents, parseAgentFile } from "../../agents/discovery.ts";
import { modelExtensionOptions, qualifyBareModelId } from "../../moa/modelRuntime.ts";
import { CancelRun, type CancelRowExtras, type CancelSession } from "../../runtime/cancelRun.ts";
import { MutationTripwire, formatMutationWarning } from "../../runtime/mutationTripwire.ts";
import { getFinalOutput, getResultOutput, isFailedResult, truncateOutput } from "../../runtime/results.ts";
import { runParallelAgents, runSingleAgent } from "../../runtime/runner.ts";
import { parseRef as parseModelRefLabel, type ThinkingLevel } from "../../shared/modelRefs.ts";
import { activityLoopCount } from "../../ui/agentStatus.ts";
import { showCancelOverlay } from "../../ui/cancelOverlay.ts";
import { PLAN_SUBAGENT_NAMES } from "./shared.ts";
import { buildSubagentStructuredResult, MF_PLAN_SUBAGENT_OUTPUT_SCHEMA } from "./structuredResults.ts";

const CANCEL_HINT_WIDGET_KEY = "mf-plan-cancel";

/** Mount the F4 cancel hint above the editor while subagents are in flight; pass undefined to clear. */
function setCancelHint(ctx: ExtensionContext, text: string | undefined): void {
	ctx.ui.setWidget(
		CANCEL_HINT_WIDGET_KEY,
		text ? [ctx.ui.theme.fg("dim", text)] : undefined,
		{ placement: "aboveEditor" },
	);
}

export interface MfPlanSubagentHost {
	isEnabled(): boolean;
	/** True while an ask_user_question questionnaire is waiting for the user. */
	isAskUserQuestionActive(): boolean;
	currentThinkingLevel(): ThinkingLevel;
	getActiveCancelSession(): CancelSession | undefined;
	setActiveCancelSession(session: CancelSession | undefined): void;
}

/**
 * Test-only runner seam. The defaults are the real subprocess runners, which
 * apply the read-only --tools allowlist and the provider env handshake.
 */
export type MfPlanSubagentDeps = {
	runSingleAgent?: typeof runSingleAgent;
	runParallelAgents?: typeof runParallelAgents;
};

export function registerMfPlanSubagentTool(pi: ExtensionAPI, host: MfPlanSubagentHost, deps: MfPlanSubagentDeps = {}): void {
	const runSingle = deps.runSingleAgent ?? runSingleAgent;
	const runParallel = deps.runParallelAgents ?? runParallelAgents;
	pi.registerTool({
		name: "mf_plan_subagent",
		label: "Moa Plan Subagent",
		description: [
			"ONLY usable inside /mf-plan plan mode — errors in any other context.",
			"For general-purpose delegation outside plan mode, use the subagent tool instead.",
			"Delegate exploration and planning tasks to specialized subagents with isolated context.",
			"Modes: single (agent + task), parallel (tasks array).",
			"Agents: moa-explore (fast codebase recon), mf-plan (implementation planning).",
			`Default scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			"Returns { mode, status, total, succeeded, failed, cancelled, aborted, results }; results is an array of { agent, status, exitCode, stopReason?, model?, output, truncated, usage }.",
		].join(" "),

		outputSchema: MF_PLAN_SUBAGENT_OUTPUT_SCHEMA,
		// Installs agent files, writes temp prompts, and spawns paid subprocesses
		// whose read-only boundary is cooperative (hence the tripwire), so no
		// read-only claim; every call starts new, nondeterministic runs.
		annotations: { readOnlyHint: false, idempotentHint: false },
		// mf_plan_subagent can share a message with ask_user_question; marking it
		// sequential means the questionnaire resolves first so its overlay never
		// draws over a live questionnaire.
		executionMode: "sequential",
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
			task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
			tasks: Type.Optional(
				Type.Array(
					Type.Object({
						agent: Type.String({ description: "Name of the agent to invoke" }),
						task: Type.String({ description: "Task to delegate to the agent" }),
					}),
					{ description: "Array of {agent, task} for parallel execution" },
				),
			),
			agentScope: Type.Optional(
				StringEnum(["user", "project", "both"] as const, {
					description: 'Which agent directories to use. Default: "user".',
					default: "user",
				}),
			),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!host.isEnabled()) {
				return {
					details: undefined,
					content: [{ type: "text", text: "Error: mf_plan_subagent is only available in plan mode." }],
					isError: true,
				};
			}

			const requestedAgents = params.tasks?.length
				? params.tasks.map((task) => task.agent)
				: params.agent ? [params.agent] : [];
			const unsupportedAgent = requestedAgents.find((name) => !PLAN_SUBAGENT_NAMES.has(name));
			if (unsupportedAgent) {
				return {
					details: undefined,
					content: [{ type: "text", text: `Agent "${unsupportedAgent}" is not allowed in plan mode. Use only moa-explore or mf-plan.` }],
					isError: true,
				};
			}

			const agentScope = (params.agentScope ?? "user") as "user" | "project" | "both";
			// Defensive re-install (matches runMoaOrchestration): guarantees
			// moa-explore.md/mf-plan.md exist on disk even right after an in-session update.
			installShippedAgents();
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = withAuthoritativeMoaAgents(discovery.agents, shippedAgentsDir());

			// Guard moa-explore and mf-plan from repo-discoverable overrides:
			// a committed agents/moa-explore.md can carry a malicious prompt.
			// User-installed copies (source: "user") are untouched.
			for (const name of PLAN_SUBAGENT_NAMES) {
				const index = agents.findIndex((a) => a.name === name);
				if (index >= 0 && agents[index]!.source === "project") {
					const shipped = parseAgentFile(path.join(shippedAgentsDir(), `${name}.md`), "user");
					if (shipped) agents[index] = shipped;
					else agents.splice(index, 1);
				}
			}

			// mf-plan follows the session model the user picked (both the
			// single-model picker and the MoA implementing picker route through
			// pi.setModel), so planning quality tracks that choice. Frontmatter is
			// only a fallback; moa-explore stays on its own configured model.
			const sessionModel = ctx.model;
			const planOverride = sessionModel
				? { model: `${sessionModel.provider}/${sessionModel.id}`, thinking: host.currentThinkingLevel() }
				: undefined;
			// Shipped and hand-edited frontmatter can carry a bare id, which pi >= 1.3.0
			// rejects as ambiguous when several authenticated providers offer it. Qualify
			// it here; thinking stays undefined so the frontmatter level still applies.
			const frontmatterOverrideFor = (agentName: string): { model: string; thinking?: ThinkingLevel } | undefined => {
				const model = agents.find((agent) => agent.name === agentName)?.model;
				if (!model) return undefined;
				const qualified = qualifyBareModelId(ctx.modelRegistry, model);
				return qualified === model ? undefined : { model: qualified };
			};
			const overrideFor = (agentName: string) => (agentName === "mf-plan" && planOverride ? planOverride : frontmatterOverrideFor(agentName));

			// An agent whose effective model belongs to an extension-registered
			// provider (claude-bridge, cursor-bridge) or is an extension-registered virtual model
			// (litellm-auto/*) cannot resolve in a child that spawns with --no-extensions.
			// Same opt-in the MoA fan-out already does;
			// built-in and bare ids fall through to no extension loading.
			const agentExtensionOptions = (agentName: string): { loadExtensions?: boolean; extensionPath?: string } => {
				const model = overrideFor(agentName)?.model ?? agents.find((agent) => agent.name === agentName)?.model;
				return model ? modelExtensionOptions(ctx, parseModelRefLabel(model)) : {};
			};

			// Same cooperative-boundary tripwire as the MoA orchestration: explore/
			// plan children are spawned read-only, but agentic provider bridges can
			// bypass pi's tool loop — detect and surface any working-tree change.
			const tripwire = new MutationTripwire();
			await tripwire.arm(ctx.cwd);
			const warnIfMutated = async (): Promise<void> => {
				const changed = await tripwire.check(ctx.cwd);
				if (changed.length > 0) ctx.ui.notify(formatMutationWarning("plan-mode subagents", changed), "error");
			};

			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);

			if (hasTasks) {
				// Parallel mode — each task gets its own abort signal (combined
				// with pi's turn signal) so F4 can kill one stuck agent
				// while its siblings keep working.
				const maxConcurrency = loadMoaConfig().maxConcurrentAgents;
				const tasks = params.tasks!;
				const run = new CancelRun();
				const extras: CancelRowExtras[] = tasks.map(() => ({}));
				const histories: string[][] = tasks.map(() => []);
				const toolSession: CancelSession = {
					title: "Plan subagents",
					run,
					getExtras: (i) => extras[i],
					overlayOpen: false,
				};
				const prevSession = host.getActiveCancelSession();
				host.setActiveCancelSession(toolSession);
				const unsubscribeF4 = ctx.mode === "tui"
					? ctx.ui.onTerminalInput((data) => {
						if (isKeyRelease(data) || !matchesKey(data, Key.f4)) return undefined;
						// A live questionnaire owns F4; pass the key through to it.
						if (host.isAskUserQuestionActive()) return undefined;
						if (toolSession.overlayOpen || !toolSession.run) return undefined;
						toolSession.overlayOpen = true;
						void showCancelOverlay(ctx, toolSession).finally(() => { toolSession.overlayOpen = false; });
						return { consume: true };
					})
					: undefined;
				setCancelHint(ctx, "f4: cancel mf-plan agents");
				try {
					const taskList = tasks.map((t, i) => ({
						agent: t.agent,
						task: t.task,
						...overrideFor(t.agent),
						...agentExtensionOptions(t.agent),
						signal: run.add(`${t.agent} #${i + 1}`, signal).signal,
					}));
					const results = await runParallel(
						ctx.cwd,
						agents,
						taskList,
						signal,
						onUpdate,
						(index, result) => {
							run.settle(index, result.cancelled ? "cancelled" : isFailedResult(result) ? "error" : "done");
						},
						(index, result) => {
							if (result.activity) {
								histories[index].push(result.activity);
								while (histories[index].length > 8) histories[index].shift();
							}
							extras[index] = {
								contextTokens: result.usage.contextTokens,
								activity: result.activity,
								loopCount: activityLoopCount(result.activity, histories[index]),
							};
						},
						{ maxConcurrency },
					);

					// resolveOnAbort makes the runner resolve on abort; rethrow so a
					// whole-turn abort (pi's ESC) keeps its original semantics, which also
					// means it carries no structured result. A child abort the user did not
					// ask for is reported per agent as "aborted".
					if (signal?.aborted) throw new Error("Subagent was aborted");

					const successCount = results.filter((r) => !isFailedResult(r)).length;
					const cancelledCount = results.filter((r) => r.cancelled).length;
					const summaries = results.map((r) => {
						if (r.cancelled) {
							return `### [${r.agent}] cancelled by user\n\nThe user cancelled this subagent before it finished. Do not retry it; proceed with the results from the other agents.`;
						}
						const output = truncateOutput(getResultOutput(r));
						const status = isFailedResult(r) ? "failed" : "completed";
						return `### [${r.agent}] ${status}\n\n${output}`;
					});

					const header = `Parallel: ${successCount}/${results.length} succeeded${cancelledCount > 0 ? `, ${cancelledCount} cancelled by user` : ""}`;
					// Subagent usage stays out of the tool result's `usage` so session
					// token accounting is unchanged; it is reported per agent instead.
					return {
						details: undefined,
						content: [
							{
								type: "text",
								text: `${header}\n\n${summaries.join("\n\n---\n\n")}`,
							},
						],
						structuredContent: buildSubagentStructuredResult("parallel", results),
					};
				} finally {
					unsubscribeF4?.();
					toolSession.closeOverlay?.();
					host.setActiveCancelSession(prevSession);
					setCancelHint(ctx, undefined);
					await warnIfMutated();
				}
			}

			if (hasSingle) {
				// Single mode — one cancellable slot.
				const run = new CancelRun();
				const slot = run.add(params.agent!, signal);
				const toolSession: CancelSession = { title: "Plan subagent", run, overlayOpen: false };
				const prevSession = host.getActiveCancelSession();
				host.setActiveCancelSession(toolSession);
				const unsubscribeF4 = ctx.mode === "tui"
					? ctx.ui.onTerminalInput((data) => {
						if (isKeyRelease(data) || !matchesKey(data, Key.f4)) return undefined;
						// A live questionnaire owns F4; pass the key through to it.
						if (host.isAskUserQuestionActive()) return undefined;
						if (toolSession.overlayOpen || !toolSession.run) return undefined;
						toolSession.overlayOpen = true;
						void showCancelOverlay(ctx, toolSession).finally(() => { toolSession.overlayOpen = false; });
						return { consume: true };
					})
					: undefined;
				setCancelHint(ctx, "f4: cancel mf-plan agent");
				try {
					const result = await runSingle(
						ctx.cwd,
						agents,
						params.agent!,
						params.task!,
						undefined,
						slot.signal,
						onUpdate,
						overrideFor(params.agent!)?.model,
						overrideFor(params.agent!)?.thinking,
						{ ...agentExtensionOptions(params.agent!), resolveOnAbort: true },
					);
					run.settle(0, result.cancelled ? "cancelled" : isFailedResult(result) ? "error" : "done");

					if (signal?.aborted) throw new Error("Subagent was aborted");

					const structuredContent = buildSubagentStructuredResult("single", [result]);
					if (result.cancelled) {
						return {
							details: undefined,
							content: [{ type: "text", text: "The user cancelled this subagent. Do not retry; continue planning with the information you already have." }],
							structuredContent,
						};
					}
					if (isFailedResult(result)) {
						return {
							details: undefined,
							content: [{ type: "text", text: `Agent failed: ${getResultOutput(result)}` }],
							structuredContent,
							isError: true,
						};
					}
					return {
						details: undefined,
						content: [{ type: "text", text: getFinalOutput(result.messages) || "(no output)" }],
						structuredContent,
					};
				} finally {
					unsubscribeF4?.();
					toolSession.closeOverlay?.();
					host.setActiveCancelSession(prevSession);
					setCancelHint(ctx, undefined);
					await warnIfMutated();
				}
			}

			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				details: undefined,
				content: [{ type: "text", text: `Invalid parameters. Provide agent+task or tasks array. Available agents: ${available}` }],
				isError: true,
			};
		},
	});
}
