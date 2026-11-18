/**
 * Observe overlay — the F3 viewer of an agent's transcript while it runs. The
 * generated `ObserveOverlay` dialog draws it; the adapter re-renders it from
 * the session on every tick, so the transcript streams while the overlay is
 * open. During the fan-out the number keys switch agent; while synthesizing
 * the synthesizer is the only agent.
 */
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { stripControlCharacters } from "../shared/controlChars.ts";
import { transcriptBody, truncateFromStart } from "./agentTranscript.ts";
import { openObserveOverlayDialog, type ObserveDialogAgent } from "./moa-dialogs.ts";

export interface ObserveAgentData {
	label: string;
	model: string;
	task: string;
	messages: Message[];
	partial?: Message;
	state: "working" | "done" | "error" | "cancelled";
}

export interface ObserveSession {
	title: string;
	phase: "fanout" | "synthesizing";
	agents: ObserveAgentData[];
	synthesizer?: ObserveAgentData;
	overlayOpen: boolean;
	closeOverlay?: () => void;
}

const MAX_RENDERED_CHARS = 40_000;
const MAX_TASK_WIDTH = 120;

/** The agent's task on one line, cut to a readable width. */
function observeAgentTask(agent: ObserveAgentData): string {
	return truncateToWidth(agent.task.replace(/\s+/g, " ").trim(), MAX_TASK_WIDTH, "…", false);
}

/**
 * The agent's transcript as markdown: completed messages plus the one still streaming,
 * terminal controls removed, the oldest text dropped once the budget is spent.
 */
export function observeAgentBody(agent: ObserveAgentData, budget = MAX_RENDERED_CHARS): string {
	const body = stripControlCharacters(stripTerminalSequences(transcriptBody(agent.messages, agent.partial, agent.state, budget)));
	return body.length <= budget ? body : truncateFromStart(body, budget);
}

/** Render completed plus currently streaming message content for an observed agent, under its heading. */
export function formatAgentMarkdown(agent: ObserveAgentData): string {
	const header = [`## ${agent.label}`, `_${agent.model} · ${agent.state}_`, "", `**Task:** ${observeAgentTask(agent)}`, ""].join("\n");
	const contentBudget = Math.max(0, MAX_RENDERED_CHARS - header.length - 1);
	const result = `${header}${observeAgentBody(agent, contentBudget)}`;
	return result.length <= MAX_RENDERED_CHARS ? result : truncateFromStart(result, MAX_RENDERED_CHARS);
}

/** The dialog's agents: the proposers during the fan-out, the synthesizer while it synthesizes. */
export function observeDialogAgents(session: ObserveSession): ObserveDialogAgent[] {
	const agents = session.phase === "synthesizing" ? (session.synthesizer ? [session.synthesizer] : []) : session.agents;
	return agents.map((agent) => ({
		label: agent.label,
		model: agent.model,
		task: observeAgentTask(agent),
		state: agent.state,
		lines: [],
		body: observeAgentBody(agent),
	}));
}

/** Show the observer for the session. Resolves when closed. Outside TUI mode there is no overlay surface. */
export async function showObserveOverlay(ctx: ExtensionContext, session: ObserveSession): Promise<void> {
	if (ctx.mode !== "tui") return;
	await openObserveOverlayDialog(ctx, session, observeDialogAgents);
}
