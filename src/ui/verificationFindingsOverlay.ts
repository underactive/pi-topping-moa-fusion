import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { stripControlCharacters } from "../shared/controlChars.ts";
import { openFindingsViewerDialog } from "./moa-dialogs.ts";

/** The verifier's report as the viewer shows it: terminal controls in verifier-authored text removed. */
export function findingsForDisplay(findingsMarkdown: string): string {
	return stripControlCharacters(stripTerminalSequences(findingsMarkdown));
}

/**
 * Show the complete verifier report in the read-only, scrollable findings viewer. This is
 * a non-terminal step in the post-verification decision: closing it returns to the same
 * repair/accept choices. Outside TUI mode there is no overlay surface, so it returns at
 * once rather than opening a view-and-return loop the user cannot see.
 */
export async function showVerificationFindings(ctx: ExtensionContext, findingsMarkdown: string): Promise<void> {
	if (ctx.mode !== "tui") return;
	await openFindingsViewerDialog(ctx, findingsForDisplay(findingsMarkdown));
}
