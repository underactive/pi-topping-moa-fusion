/**
 * The MoA progress table as the generated `MoaTable` draws it (`./generated/moa/progress.ts`,
 * from the mockup in `../pi-topping-mockups`).
 *
 * Hand-written. `renderMoaTable` turns what `MoaProgressTableComponent` reads — the widget's
 * rows, phase models and run clock, plus the meter traces and formatted transcript previews the
 * component keeps — into the generated table's `MoaRun`, mounts the table for one frame and
 * returns the lines pi-tui draws. It keeps no state: the component owns the ticker, the meters
 * and the preview cache, the widget owns the rows and the clock.
 */

import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { mountOpenTui } from "@underactive/pi-topping-opentui/host";
import { resolveTheme, type ThemeSource } from "@underactive/pi-topping-opentui/theme";
import { createElement } from "react";
import { modelRefLabel, type ModelRef } from "../shared/modelRefs.ts";
import { MoaTable, tableLayout, type PhaseLabels } from "./generated/moa/progress.ts";
import { MOA_PHASES, MoaRun, type Row } from "./generated/moa/run.ts";
import { Meter } from "./generated/topping/pi.ts";
import type { MoaProgressView, PhaseModels, ProgressRow, ProposerState } from "./moaProgressWidget.ts";

/** Narrowest width the table lays itself out at; a narrower terminal clips it. */
const MIN_TABLE_WIDTH = 20;

export interface MoaTableFrame {
	view: MoaProgressView;
	/** The widget's render width. */
	width: number;
	/** Terminal rows the row budget is taken from; undefined leaves the table unbudgeted. */
	height: number | undefined;
	/** Spinner frame. */
	spin: number;
	/** A row's meter trace (by row index), newest sample last; undefined draws an idle meter. */
	meterLevels(index: number): readonly number[] | undefined;
	/** A working row's transcript preview, formatted to `width` columns: the last lines, padded above. */
	preview(index: number, row: ProgressRow, width: number): string[];
	theme: ThemeSource;
	now?: number;
}

/**
 * Agent, provider and model text as one table cell: escape sequences go whole (a provider
 * error can carry colour codes), and every other control character becomes a space, so a
 * multi-line error still wraps as words. Runs of spaces are kept: a tool's activity is shown
 * exactly as it was reported.
 */
export function tableText(text: string): string {
	return stripTerminalSequences(text).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

/** A cancelling agent is still running: it keeps its spinner and sub-rows until it settles. */
function isRunning(state: ProposerState): state is "working" | "cancelling" {
	return state === "working" || state === "cancelling";
}

/**
 * The run's total model cost. Partial (drawn with `*`) when a row that has started reports
 * no cost: its model has no pricing, or its first response has not arrived. A queued row has
 * spent nothing yet.
 */
export function totalCost(rows: readonly ProgressRow[]): { cost: number; partial: boolean } {
	let cost = 0;
	let partial = false;
	for (const row of rows) {
		if (row.costUsd !== undefined && Number.isFinite(row.costUsd)) cost += row.costUsd;
		else if (row.state !== "queued") partial = true;
	}
	return { cost, partial };
}

/** Each phase's model(s) as the band names them; the table drops the provider itself. */
function phaseModelNames(models: PhaseModels): MoaRun["phaseModels"] {
	const name = (ref: ModelRef) => tableText(modelRefLabel(ref));
	const names: MoaRun["phaseModels"] = {};
	for (const phase of MOA_PHASES) {
		const assigned = models[phase];
		if (assigned) names[phase] = Array.isArray(assigned) ? assigned.map(name) : name(assigned);
	}
	return names;
}

function toRunRow(row: ProgressRow, index: number, label: string, levels: readonly number[] | undefined, transcript: string[]): Row {
	const meter = new Meter();
	if (levels) meter.levels = [...levels];
	return {
		key: String(index),
		phase: row.phase,
		label,
		state: isRunning(row.state) ? "working" : row.state,
		statusText: tableText(row.statusText),
		...(row.thinking !== undefined ? { thinking: row.thinking } : {}),
		ctx: row.contextTokens ?? 0,
		ctxWindow: row.contextWindow ?? 0,
		...(row.activity ? { activity: tableText(row.activity) } : {}),
		history: [],
		turns: row.turns,
		tools: row.toolCalls,
		...(row.costUsd !== undefined ? { cost: row.costUsd } : {}),
		out: row.outputTokens,
		workedMs: row.elapsedMs,
		meter,
		transcript,
	};
}

/**
 * Rows a frame can possibly need, so the mount never cuts the table: every agent row with the
 * most sub-rows it can carry (error detail, activity, preview and its blank), each phase's
 * heading and blank, the band, and the chrome. The frame fits itself to what is drawn.
 */
function frameHeight(rows: number): number {
	return Math.max(40, rows * 16 + 32);
}

/** The table's lines for one frame, each exactly `max(width, MIN_TABLE_WIDTH)` columns. */
export function renderMoaTable(frame: MoaTableFrame): string[] {
	const { view } = frame;
	const now = frame.now ?? Date.now();
	const width = Math.max(MIN_TABLE_WIDTH, Math.floor(frame.width));
	const rows = view.progressRows();
	const labels = rows.map((row) => tableText(row.label));
	// The previews are wrapped to the width the table will give them.
	const { previewWidth } = tableLayout(labels, width);
	const previews = view.previewVisible && previewWidth > 0;

	const run = new MoaRun();
	run.rows = rows.map((row, index) => toRunRow(
		row,
		index,
		labels[index]!,
		frame.meterLevels(index),
		previews && isRunning(row.state) && row.transcript ? frame.preview(index, row, previewWidth).map(tableText) : [],
	));
	run.activePhase = view.activePhase();
	run.phaseModels = phaseModelNames(view.phaseModels());
	run.activeMs = view.totalElapsedMs(now);
	run.waitingMs = view.totalWaitingMs(now);
	run.waiting = view.isWaitingForUser();
	run.spin = frame.spin;
	run.previewVisible = view.previewVisible;
	const total = totalCost(rows);
	run.totalCost = () => total;

	const phaseLabels: PhaseLabels = {};
	for (const phase of MOA_PHASES) phaseLabels[phase] = tableText(view.phaseLabel(phase));

	const mounted = mountOpenTui(
		createElement(MoaTable, {
			run,
			width,
			title: tableText(view.title),
			...(view.planName ? { planName: tableText(view.planName) } : {}),
			phaseLabels,
			minimal: view.minimalFanoutHeader,
			...(frame.height !== undefined ? { height: frame.height } : {}),
		}),
		{ width, height: frameHeight(rows.length), theme: resolveTheme(frame.theme), fitContent: true },
	);
	try {
		return mounted.lines();
	} finally {
		mounted.unmount();
	}
}
