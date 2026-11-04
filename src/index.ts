import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";

import { installShippedAgents, shippedAgentsDir, withAuthoritativeMoaAgents } from "./agents/authoritative.ts";
import { discoverAgents } from "./agents/discovery.ts";
import {
	buildImplementationKickoffMessage,
	resolveHandoffPlan,
	type ImplementationHandoff,
} from "./moa/implementationRetry.ts";
import { kickoffDelivery, modelRefLabel } from "./shared/modelRefs.ts";
import { loadMoaConfig } from "./config/settings.ts";
import { getPlanFilePath, readRepoPlanFile, saveRepoPlanFile } from "./planning/planFile.ts";
import { chooseAndReviewSavedPlan } from "./planning/savedPlanReview.ts";
import { showImplementingModelPicker } from "./ui/moaModelPicker.ts";
import { showMoaSetup } from "./ui/moaSetupOverlay.ts";
import { runCriteriaGeneration } from "./moa/verificationCriteria.ts";
import { resolveHeadCommit } from "./moa/verifyGate.ts";
import { runInteractiveOpinion, type OpinionHost } from "./opinion/runOpinion.ts";
import { runInteractiveDebate } from "./debate/runDebate.ts";
import { createSpecRunner } from "./spec/runSpec.ts";
import { createPlanModeController } from "./planning/planMode.ts";
import { registerEnterPlanModeTool, runInteractivePlanMode } from "./planning/tools/enterPlanMode.ts";
import { registerExitPlanModeTool } from "./planning/tools/exitPlanMode.ts";
import { registerMfPlanSubagentTool } from "./planning/tools/mfPlanSubagent.ts";
import { registerWritePlanTool } from "./planning/tools/writePlan.ts";

export default function mfPlanExtension(pi: ExtensionAPI): void {
	const controller = createPlanModeController(pi);
	const opinionHost: OpinionHost = {
		currentThinkingLevel: controller.currentThinkingLevel,
		getActiveCancelSession: controller.getActiveCancelSession,
		setActiveCancelSession: controller.setActiveCancelSession,
		openCancelOverlayIfActive: controller.openCancelOverlayIfActive,
		getActiveObserveSession: controller.getActiveObserveSession,
		setActiveObserveSession: (session) => { controller.moaRunHost.setActiveObserveSession(session); },
		setRunningProgressWidget: controller.moaRunHost.setRunningProgressWidget,
	};
	const debateHost = opinionHost;
	const runSpec = createSpecRunner(controller);
	const togglePlanMode = async (ctx: Parameters<typeof controller.exitPlanMode>[0], prompt?: string): Promise<void> => {
		if (controller.questionnaireBusy(ctx)) return;
		if (controller.getActiveCancelSession()?.run) {
			ctx.ui.notify("An MoA run is in progress.", "warning");
			return;
		}
		if (controller.isEnabled()) controller.exitPlanMode(ctx);
		else await runInteractivePlanMode(pi, controller, ctx, prompt);
	};

	pi.registerFlag("mf-plan", {
		description: "Start in MoA Fusion plan mode (read-only with 5-phase workflow)",
		type: "boolean",
		default: false,
	});
	pi.registerCommand("mf-plan", {
		description: "Toggle 'Mixture of Agents' plan mode — append a prompt (e.g. /mf-plan add dark mode) to skip the editor",
		handler: async (args, ctx) => togglePlanMode(ctx, args.trim() || undefined),
	});
	pi.registerCommand("mf-preview", {
		description: "Toggle the MoA live preview under the agent table in the active run",
		handler: async (_args, ctx) => { controller.toggleLivePreview(ctx); },
	});
	pi.registerCommand("mf-opinion", {
		description: "Ask up to 5 models for independent read-only opinions — append a question (e.g. /mf-opinion is X sound?) to skip the editor",
		handler: async (args, ctx) => { if (controller.questionnaireBusy(ctx)) return; await runInteractiveOpinion(pi, opinionHost, ctx, args.trim() || undefined); },
	});
	pi.registerCommand("mf-debate", {
		description: "Run a read-only multi-round debate between up to 5 models — append a topic (e.g. /mf-debate is X sound?) to skip the editor",
		handler: async (args, ctx) => { if (controller.questionnaireBusy(ctx)) return; await runInteractiveDebate(pi, debateHost, ctx, args.trim() || undefined); },
	});
	pi.registerCommand("mf-spec", {
		description: "Clarify a rough request into an approved planning brief for /mf-plan — append the request (e.g. /mf-spec add dark mode) to skip the editor",
		handler: async (args, ctx) => runSpec(ctx, args.trim() || undefined),
	});
	pi.registerCommand("mf-plan-clear", {
		description: "Clear the completed plan state so /mf-plan starts a fresh planning round (approved plans stay in .pi/mf-plan/)",
		handler: async (_args, ctx) => { if (controller.questionnaireBusy(ctx)) return; await controller.clearCompletedPlan(ctx); },
	});
	pi.registerCommand("mf-plan-settings", {
		description: "Configure the explore and cheap/fast agents, agent rosters for MoA roles, plan options, max concurrent agents, and the decision classifier",
		handler: async (_args, ctx) => {
			if (controller.questionnaireBusy(ctx)) return;
			installShippedAgents();
			const saved = await showMoaSetup(ctx, controller.currentThinkingLevel());
			if (saved) ctx.ui.notify("MoA Fusion Settings saved.");
		},
	});
	pi.registerCommand("mf-plan-implement", {
		description: "Retry implementation of the last approved MoA plan, optionally with a different model",
		handler: async (_args, ctx) => {
			if (controller.questionnaireBusy(ctx)) return;
			if (controller.isEnabled()) controller.exitPlanMode(ctx);
			let handoff = controller.getImplementationHandoff();
			let plan: string | null = null;
			let filePath = getPlanFilePath();

			if (handoff) {
				plan = resolveHandoffPlan(handoff, ctx.cwd);
				filePath = handoff.planFilePath || filePath;
			}

			if (!plan) {
				const saved = await chooseAndReviewSavedPlan(
					ctx,
					(task) => controller.whileWaitingForUser(ctx, task),
					{ notApprovedNotice: "Plan not approved — implementation not started." },
				);
				if (!saved) return;
				plan = saved.plan;
				filePath = saved.fullPath;
				handoff = {
					plan,
					planFilePath: filePath,
					repoPlanSlug: saved.slug,
					model: ctx.model,
					timestamp: Date.now(),
				};
			}

			const selection = await showImplementingModelPicker(
				ctx,
				controller.currentThinkingLevel(),
				"Resume implementation — choose a model and thinking level",
			);

			if (ctx.hasUI && !selection) {
				ctx.ui.notify("Implementation resume cancelled.", "warning");
				return;
			}

			if (selection) {
				await controller.applyImplementingSelection(
					ctx,
					selection,
					`Switched to ${modelRefLabel(selection.ref)} for implementation.`,
				);
			}

			// Verify a resumed implementation too: prefer the handoff's own verifier,
			// else fall back to the configured verifier so /mf-plan-implement after a
			// restart (or on a plan that predates the verifier role) is still checked.
			const config = loadMoaConfig();
			const resolvedVerifier = handoff?.verifier ?? config.verifier;
			const resolvedVerifierThinking = handoff?.verifierThinking
				?? (resolvedVerifier ? config.thinkingOverrides[modelRefLabel(resolvedVerifier)] : undefined);
			let resolvedCriteria = handoff?.verificationCriteria
				?? (handoff?.repoPlanSlug ? readRepoPlanFile(ctx.cwd, handoff.repoPlanSlug, "criteria") : undefined);
			// Criteria generation and baseline lookup run before implementation is pending, so keep the pane Working across both.
			const releaseWork = controller.holdWork();
			try {
				if (!resolvedCriteria && resolvedVerifier && config.synthesizer) {
					installShippedAgents();
					const generated = await runCriteriaGeneration({
						ctx,
						agents: withAuthoritativeMoaAgents(discoverAgents(ctx.cwd, "user").agents, shippedAgentsDir()),
						synthesizer: config.synthesizer,
						thinking: config.thinkingOverrides[modelRefLabel(config.synthesizer)],
						plan,
					});
					if (generated) {
						resolvedCriteria = generated.markdown;
						if (handoff?.repoPlanSlug) saveRepoPlanFile(resolvedCriteria, ctx.cwd, handoff.repoPlanSlug, "criteria");
					} else {
						ctx.ui.notify("Verification criteria could not be generated; the verifier will judge plan steps directly.", "warning");
					}
				}
				const updatedHandoff: ImplementationHandoff = {
					...handoff,
					plan,
					planFilePath: filePath,
					model: selection?.ref ?? handoff?.model ?? ctx.model,
					thinking: selection?.thinking ?? handoff?.thinking ?? controller.currentThinkingLevel(),
					verifier: resolvedVerifier,
					verifierThinking: resolvedVerifierThinking,
					verificationCriteria: resolvedCriteria,
					verificationRepairs: handoff?.verificationRepairs ?? 0,
					// Keep the original baseline when resuming, so commits from the earlier
					// attempt stay in the verifier's diff.
					baselineCommit: handoff?.baselineCommit ?? await resolveHeadCommit(ctx.cwd),
					timestamp: Date.now(),
				};
				controller.setImplementationHandoff(updatedHandoff);
				controller.markImplementationPending(ctx);
			} finally {
				releaseWork();
			}

			const note = "This is a manual resume of the approved plan.";
			await pi.sendUserMessage(
				buildImplementationKickoffMessage(plan, filePath, note),
				kickoffDelivery(ctx),
			);
		},
	});
	pi.registerCommand("mf-plan-verify", {
		description: "Verify the working tree against the last approved MoA plan now, without re-implementing",
		handler: async (_args, ctx) => {
			if (controller.questionnaireBusy(ctx)) return;
			await controller.verifyNow(ctx);
		},
	});
	// Secondary cancel trigger, and the only one in the mf_plan_subagent
	// tool path — there the main agent is streaming, so plain ESC must keep
	// pi's default abort-the-whole-turn behavior.
	pi.registerShortcut(Key.f4, {
		description: "Cancel running plan subagents",
		handler: async (ctx) => { if (controller.questionnaireBusy(ctx)) return; controller.openCancelOverlayIfActive(ctx); },
	});
	pi.registerShortcut(Key.f3, {
		description: "Observe running plan agents",
		handler: async (ctx) => { if (controller.questionnaireBusy(ctx)) return; controller.openObserveOverlayIfActive(ctx); },
	});
	pi.registerShortcut(Key.f2, {
		description: "Toggle the live preview under tool activity",
		handler: async (ctx) => { controller.toggleLivePreview(ctx); },
	});

	registerEnterPlanModeTool(pi, controller);
	registerWritePlanTool(pi, controller.isEnabled);
	registerMfPlanSubagentTool(pi, controller);
	registerExitPlanModeTool(pi, controller);

	// Deliberately not context_with_system (pi 0.87.0): its result is sent
	// verbatim, so a filtering mistake could drop pi's prompt and tool declarations.
	// Keep injection in before_agent_start, filtering in context, and durable
	// omissions in agent_before_settle so pi continues to own prompt/tool state.
	pi.on("context", controller.onContext);
	pi.on("before_agent_start", controller.onBeforeAgentStart);
	pi.on("agent_start", controller.onAgentStart);
	pi.on("message_start", controller.onMessageStart);
	pi.on("message_update", controller.onMessageUpdate);
	pi.on("tool_execution_start", controller.onToolExecutionStart);
	pi.on("tool_execution_end", controller.onToolExecutionEnd);
	pi.on("message_end", controller.onMessageEnd);
	pi.on("agent_before_settle", controller.onAgentBeforeSettle);
	pi.on("agent_settled", controller.onAgentSettled);
	pi.on("session_start", controller.onSessionStart);
	pi.on("session_shutdown", controller.onSessionShutdown);
}
