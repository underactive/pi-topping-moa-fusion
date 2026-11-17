/**
 * Decides whether a generated dialog can be shown, or whether the caller keeps its
 * hand-written pi-tui overlay path.
 *
 * The dialogs under `./generated/moa` are drawn at a fixed size and do not adapt to the
 * terminal: on one that is too small the overlay loses its right-hand columns or its
 * bottom rows, which hold the buttons and the key hints. The hand-written overlays work
 * at any size, so they stay as the fallback. The decision is made once, when a dialog
 * opens; a terminal shrunk while a generated dialog is open clips it.
 */
import { type ExtensionContext, VERSION } from "@earendil-works/pi-coding-agent";

/** Columns and rows: of a terminal, or of the room a dialog needs. */
export interface TerminalSize {
	readonly columns: number;
	readonly rows: number;
}

/** Room reserved for each generated dialog, measured from its own frame. */
export const MOA_SETTINGS_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 37 };
export const MOA_ROSTER_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 21 };
export const MOA_PREFLIGHT_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 28 };
export const MOA_SLOTS_DEBATE_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 19 };
export const MOA_SLOTS_OPINION_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 17 };
export const MOA_MODEL_PICKER_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 24 };
export const MOA_CANCEL_DIALOG_SIZE: TerminalSize = { columns: 84, rows: 19 };
export const MOA_WORKING_DIALOG_SIZE: TerminalSize = { columns: 72, rows: 13 };
export const MOA_OBSERVE_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 23 };
export const MOA_EXTENSION_SELECT_DIALOG_SIZE: TerminalSize = { columns: 84, rows: 17 };
export const MOA_CONFLICT_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 24 };
export const MOA_PLAN_REVIEW_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 36 };
export const MOA_FINDINGS_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 35 };
export const MOA_TABLE_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 24 };
export const MOA_PROMPT_DIALOG_SIZE: TerminalSize = { columns: 96, rows: 36 };

/**
 * `maxHeight` for `showOpenTuiDialog`: the share of the terminal's rows a dialog may take.
 * All of them, so `dialogFits` can compare rows directly.
 */
export const DIALOG_MAX_HEIGHT = 1;

/** True when the terminal is known and has room for all of `dialog`. An unknown size does not fit. */
export function dialogFits(terminal: TerminalSize | undefined, dialog: TerminalSize): boolean {
	return terminal !== undefined && terminal.columns >= dialog.columns && terminal.rows >= dialog.rows;
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function terminalSizeOf(tui: { terminal?: { columns?: unknown; rows?: unknown } }): TerminalSize | undefined {
	const columns = positiveInteger(tui.terminal?.columns);
	const rows = positiveInteger(tui.terminal?.rows);
	return columns === undefined || rows === undefined ? undefined : { columns, rows };
}

/** Semver compare; a version older than `min` is below it. */
function hostBelow(version: string, min: string): boolean {
	const v = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
	const m = min.split(".").map((n) => Number.parseInt(n, 10) || 0);
	for (let i = 0; i < 3; i++) {
		if ((v[i] ?? 0) !== (m[i] ?? 0)) return (v[i] ?? 0) < (m[i] ?? 0);
	}
	return false;
}

/**
 * The first pi on which `readTerminalSize` asks for the size. From 1.3.0, pi closes an overlay
 * dialog through that dialog's own handle, which does nothing for one that was never shown.
 * pi 1.2.0 hides the topmost overlay instead, and that could be another extension's.
 */
export const MIN_SIZE_PROBE_HOST_VERSION = "1.3.0";

/**
 * True when `ctx.ui.custom` looks like pi's (factory, options) signature. Test doubles
 * that implement only `(factory)` cannot answer the size probe without side effects.
 */
export function canProbeSize(ctx: { readonly ui: Pick<ExtensionContext["ui"], "custom"> }): boolean {
	return typeof ctx.ui.custom === "function" && ctx.ui.custom.length >= 2;
}

/**
 * The size of the terminal pi is drawing on, or `undefined` when it cannot be read.
 *
 * pi's extension context has no size of its own. `ctx.ui.custom` hands its factory the `TUI`
 * that overlays are laid out against, so the factory reads `tui.terminal` and finishes at once:
 * pi drops a component whose dialog closed before it was shown, so nothing is drawn, focused or
 * reported as blocking. Call it in TUI mode only. On a pi older than
 * `MIN_SIZE_PROBE_HOST_VERSION` nothing is asked and the size is unknown.
 */
export async function readTerminalSize(
	ctx: { readonly ui: Pick<ExtensionContext["ui"], "custom"> },
	hostVersion: string = VERSION,
): Promise<TerminalSize | undefined> {
	if (hostBelow(hostVersion, MIN_SIZE_PROBE_HOST_VERSION)) return undefined;
	try {
		return await ctx.ui.custom<TerminalSize | undefined>(
			(tui, _theme, _keybindings, done) => {
				done(terminalSizeOf(tui));
				return { render: () => [], invalidate: () => {} };
			},
			{ overlay: true },
		);
	} catch {
		return undefined;
	}
}
