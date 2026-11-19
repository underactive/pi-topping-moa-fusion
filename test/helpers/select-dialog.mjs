// The TUI's select and confirm prompts are the generated ExtensionSelect dialog, mounted through
// ui.custom (src/ui/selectPrompt.ts). A test that answers prompts with a `select(title, options)`
// stub keeps doing so: `customForSelect` mounts the real dialog, asks the stub with the exact
// title and options the adapter tagged the mount with, and drives the dialog to that answer.
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { PI_THEME } from "./opentui-dialog.mjs";

const ESC = "\u001b";
const DOWN = "\u001b[B";
const ENTER = "\r";

/**
 * A `ui.custom` that answers select prompts with `select` and passes every other mount to
 * `fallback` (or refuses it). An answer that is not one of the options closes the prompt, as
 * Esc does. `frames`, when given, collects each prompt's first frame.
 */
export function customForSelect(select, { fallback, frames, rows = 40, columns = 120 } = {}) {
	const tui = { requestRender() {}, terminal: { rows, columns } };
	return (factory, options) => {
		const prompt = options?.selectPrompt;
		if (!prompt) {
			if (fallback) return fallback(factory, options);
			return Promise.reject(new Error("Unexpected custom component"));
		}
		return new Promise((resolve, reject) => {
			let component;
			component = factory(tui, PI_THEME, {}, (value) => {
				component?.dispose?.();
				resolve(value);
			});
			frames?.push(component.render(columns).map((line) => stripTerminalSequences(line)).join("\n"));
			Promise.resolve(select(prompt.title, prompt.options)).then((answer) => {
				const index = prompt.options.indexOf(answer);
				if (index < 0) return component.handleInput(ESC);
				for (let i = 0; i < index; i++) component.handleInput(DOWN);
				component.handleInput(ENTER);
			}, (error) => {
				component.dispose?.();
				reject(error);
			});
		});
	};
}

/**
 * Route `ui`'s select prompts through the real dialog, answered by its own `select` stub; its
 * other `custom` mounts are unchanged. A prompt whose dialog fails to draw falls back to pi's
 * select in production; here that failure throws, so a test cannot pass on the fallback.
 * Mutates and returns `ui`.
 */
export function routeSelectPrompts(ui, options = {}) {
	const select = ui.select;
	const fallback = ui.custom;
	const notify = ui.notify;
	ui.custom = customForSelect((title, choices) => select(title, choices), { ...options, ...(fallback ? { fallback } : {}) });
	ui.notify = (message, ...rest) => {
		if (String(message).startsWith("Prompt failed:")) throw new Error(`The select dialog failed to draw: ${message}`);
		return notify?.(message, ...rest);
	};
	return ui;
}
