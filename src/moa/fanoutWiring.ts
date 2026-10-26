import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { AgentConfig } from "../agents/discovery.ts";
import type { CancelRun, CancelSession } from "../runtime/cancelRun.ts";
import { getResultOutput, isFailedResult, statusDetail, type SingleResult } from "../runtime/results.ts";
import { runParallelAgentsWithModels, type ModelParallelAgentTask, type runSingleAgent } from "../runtime/runner.ts";
import type { ModelRef } from "../shared/modelRefs.ts";
import type { MoaProgressWidget } from "../ui/moaProgressWidget.ts";
import type { ObserveSession } from "../ui/observeOverlay.ts";
import { resolveModelCost } from "./modelRuntime.ts";

export interface WidgetFollowUp {
	/** Follow-up task; runWidgetFanout re-arms the slot's CancelRun row and supplies its signal. */
	task: Omit<ModelParallelAgentTask, "signal">;
	/** Working-row status for the follow-up's whole run (onStart does not fire for it). */
	detail: string;
}

export interface WidgetFanoutOptions {
	ctx: ExtensionContext;
	agents: AgentConfig[];
	tasks: ModelParallelAgentTask[];
	run: CancelRun;
	session: CancelSession;
	widget: MoaProgressWidget;
	observe: ObserveSession;
	models: ModelRef[];
	indexMap: (index: number) => number;
	maxConcurrency: number;
	followUp?: (index: number, result: SingleResult) => WidgetFollowUp | undefined;
	runSingleAgent?: typeof runSingleAgent;
}

/**
 * Runs a batch through runParallelAgentsWithModels wired to settle the
 * CancelRun and mirror progress into the widget and observe session — the
 * settle/onProgress plumbing shared by every MoA fan-out variant.
 */
export async function runWidgetFanout(options: WidgetFanoutOptions): Promise<SingleResult[]> {
	const { ctx, agents, tasks, run, session, widget, observe, models, indexMap, maxConcurrency } = options;
	const followUp = options.followUp
		? (index: number, result: SingleResult): ModelParallelAgentTask | undefined => {
			// A cancelled run starts nothing new.
			if (run.cancelAllRequested) return undefined;
			const next = options.followUp?.(index, result);
			if (!next) return undefined;
			// Batch index == CancelRun index because every caller registers rows in task order.
			const signal = run.rearm(index);
			if (!signal) return undefined;
			const widgetIndex = indexMap(index);
			widget.update(widgetIndex, "working", next.detail);
			const observed = observe.agents[widgetIndex];
			if (observed) {
				observed.task = next.task.task;
				observed.messages = [];
				observed.partial = undefined;
				observed.state = "working";
			}
			return { ...next.task, signal };
		}
		: undefined;
	const unsubscribe = run.onChange(() => {
		run.agents.forEach((agent, index) => {
			if (agent.state === "cancelling") widget.update(indexMap(index), "cancelling");
		});
	});
	session.run = run;
	try {
		return await runParallelAgentsWithModels(
			ctx.cwd,
			agents,
			tasks,
			undefined,
			(index, result) => {
				const widgetIndex = indexMap(index);
				widget.updateTranscript(widgetIndex, result.messages);
				const observed = observe.agents[widgetIndex];
				if (observed) {
					observed.messages = result.messages;
					observed.partial = undefined;
				}
				if (result.cancelled) {
					run.settle(index, "cancelled");
					widget.update(widgetIndex, "cancelled");
					if (observed) observed.state = "cancelled";
				} else if (isFailedResult(result)) {
					run.settle(index, "error");
					widget.update(widgetIndex, "error", statusDetail(getResultOutput(result)));
					if (observed) observed.state = "error";
				} else {
					run.settle(index, "done");
					widget.update(widgetIndex, "done");
					if (observed) observed.state = "done";
				}
			},
			(index, result) => {
				const widgetIndex = indexMap(index);
				widget.updateUsage(
					widgetIndex,
					result.usage.contextTokens,
					result.usage.turns,
					result.usage.toolCalls,
					resolveModelCost(ctx, models[widgetIndex], result.usage),
				);
				if (result.activity) widget.updateActivity(widgetIndex, result.activity);
				if (result.outputActivity) widget.updateOutput(widgetIndex, result.outputActivity.tokens, result.outputActivity.revision);
				widget.updateTranscript(widgetIndex, result.messages, result.partialAssistant);
				const observed = observe.agents[widgetIndex];
				if (observed) {
					observed.messages = result.messages;
					observed.partial = result.partialAssistant;
				}
			},
			{
				maxConcurrency,
				followUp,
				runSingleAgent: options.runSingleAgent,
				onStart: (index) => {
					const widgetIndex = indexMap(index);
					widget.update(widgetIndex, "working");
					const observed = observe.agents[widgetIndex];
					if (observed) observed.state = "working";
				},
			},
		);
	} finally {
		unsubscribe();
		session.run = undefined;
	}
}
