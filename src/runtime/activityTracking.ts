import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import { isValidContentIndex } from "./wire.ts";

type AssistantContentPart = AssistantMessage["content"][number];

/**
 * The only fields `apply` reads. Declared structurally rather than as the wire
 * union so both the JSON-protocol delta and the in-process
 * `MessageUpdateEvent["assistantMessageEvent"]` are assignable — those two
 * diverged when JSON `toolcall_start` gained required `id`/`toolName` (#7953).
 */
export interface PartialAssistantDelta {
	type: string;
	contentIndex?: number;
	delta?: string;
	toolCall?: ToolCall;
}

/**
 * Rebuilds the in-flight assistant message from streamed deltas.
 *
 * `message_update` carries only `contentIndex`-addressed deltas, so a live view
 * of what an agent is writing has to be reassembled client-side. Tool calls
 * materialise only at `toolcall_end`, once their arguments have finished
 * streaming and are parseable.
 */
export class PartialAssistantAssembler {
	#template: AssistantMessage | undefined;
	#parts: (AssistantContentPart | undefined)[] = [];

	start(message: AgentMessage | undefined): void {
		this.#template = message?.role === "assistant" ? message : undefined;
		this.#parts = [];
	}

	apply(assistantEvent: PartialAssistantDelta | undefined): void {
		if (!assistantEvent) return;
		const contentIndex = assistantEvent.contentIndex;
		// Every handled delta kind is content-indexed, so an absent or out-of-range
		// index is a no-op — same net effect as the previous `in` check.
		if (!isValidContentIndex(contentIndex)) return;
		if (assistantEvent.type === "text_delta" && typeof assistantEvent.delta === "string") {
			const part = this.#parts[contentIndex];
			if (part?.type === "text") part.text += assistantEvent.delta;
			else this.#parts[contentIndex] = { type: "text", text: assistantEvent.delta };
		} else if (assistantEvent.type === "thinking_delta" && typeof assistantEvent.delta === "string") {
			const part = this.#parts[contentIndex];
			if (part?.type === "thinking") part.thinking += assistantEvent.delta;
			else this.#parts[contentIndex] = { type: "thinking", thinking: assistantEvent.delta };
		} else if (assistantEvent.type === "toolcall_end" && assistantEvent.toolCall) {
			this.#parts[contentIndex] = assistantEvent.toolCall;
		}
	}

	/** The message as it currently stands, or undefined before any content arrives. */
	snapshot(): Message | undefined {
		if (!this.#template) return undefined;
		const content = this.#parts.filter((part) => part !== undefined);
		return content.length > 0 ? { ...this.#template, content } : undefined;
	}

	clear(): void {
		this.#template = undefined;
		this.#parts = [];
	}
}
