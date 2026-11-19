/**
 * Select and confirm prompts in the shared dialog style. In the TUI they open the generated
 * `ExtensionSelect` dialog (`./moa-dialogs.ts`) in place of pi's built-in selector; elsewhere
 * (RPC, print) pi's own `ctx.ui.select` and `ctx.ui.confirm` ask, as before. Every prompt says
 * in its footer what Esc and Cancel do there, so each caller passes that copy.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openExtensionSelectDialog, type SelectPromptCopy } from "./moa-dialogs.ts";

export type { SelectPromptCopy } from "./moa-dialogs.ts";
export { selectPromptBodyWidth } from "./moa-dialogs.ts";

/** Ask the user to pick one of `options`. Resolves the option, or undefined when they close the prompt. */
export function selectPrompt(
	ctx: ExtensionContext,
	title: string,
	options: string[],
	copy: SelectPromptCopy,
): Promise<string | undefined> {
	if (ctx.mode !== "tui") return ctx.ui.select(title, options);
	return openExtensionSelectDialog(ctx, title, options, copy);
}

export interface ConfirmPromptCopy extends SelectPromptCopy {
	/** The option that confirms, e.g. "Clear the plan". */
	confirm: string;
	/** The option that declines, e.g. "Keep it". */
	decline: string;
}

/**
 * Ask a yes/no question. In the TUI it is a two-option prompt with `message` as its body;
 * elsewhere pi's `ctx.ui.confirm`. Resolves true only for the confirming option.
 */
export async function confirmPrompt(
	ctx: ExtensionContext,
	title: string,
	message: string,
	copy: ConfirmPromptCopy,
): Promise<boolean> {
	if (ctx.mode !== "tui") return ctx.ui.confirm(title, message);
	const { confirm, decline, ...footer } = copy;
	return (await openExtensionSelectDialog(ctx, `${title}\n${message}`, [confirm, decline], footer)) === confirm;
}
