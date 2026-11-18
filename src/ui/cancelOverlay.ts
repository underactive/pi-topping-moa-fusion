/**
 * Cancel overlay — the list of in-flight subagents, opened by ESC during MoA
 * orchestration (or F4 in either planning path). The generated `CancelOverlay`
 * dialog draws it; the adapter re-renders it from `session.run` on every tick,
 * so it never shows stale rows and survives the orchestrator swapping
 * `session.run` between phases (fan-out → synthesis) while it is open. Enter
 * cancels the selected agent and keeps the list open so more can be cancelled;
 * Cancel ALL aborts the whole run and closes.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CancelSession } from "../runtime/cancelRun.ts";
import { openCancelOverlayDialog } from "./moa-dialogs.ts";

/** Show the cancel overlay for the session's live run. Resolves when closed. Outside TUI mode there is no overlay surface. */
export async function showCancelOverlay(ctx: ExtensionContext, session: CancelSession): Promise<void> {
	if (ctx.mode !== "tui") return;
	await openCancelOverlayDialog(ctx, session);
}
