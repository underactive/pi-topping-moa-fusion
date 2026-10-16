import { calculateCost, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

import { loadMoaConfig, saveMoaConfig } from "../config/settings.ts";
import type { UsageStats } from "../runtime/results.ts";
import { modelRefLabel, type ModelRef, type ThinkingLevel } from "../shared/modelRefs.ts";

/**
 * pi's internal `api` id for extension-registered virtual models (the autorouter's
 * `litellm-auto/*`). pi does not export the constant, so mirror the value the
 * autorouter extension pins in its own catalog.ts.
 */
const VIRTUAL_MODEL_API = "pi-virtual";

/**
 * Whether routing this model in a child subprocess requires loading the extension that
 * registered its provider. True for native extension providers (claude-bridge) — surfaced by
 * getRegisteredProviderIds() — and for virtual models registered via registerVirtualModel
 * (litellm-auto/*). A virtual model's provider never reaches getRegisteredProviderIds():
 * registerVirtualModel keeps it in a separate virtual-model map, so a child spawned with a plain
 * --no-extensions cannot resolve `litellm-auto/auto` and dies with "Model not found". External
 * extensions can register virtual models too, so this keys off pi's virtual-model api id rather
 * than a hardcoded provider name.
 */
export function modelUsesExtensionRegisteredProvider(ctx: ExtensionContext, ref: ModelRef): boolean {
	if (ctx.modelRegistry.getRegisteredProviderIds().includes(ref.provider)) return true;
	// Only an extension can register a virtual (api === "pi-virtual") model, so one mandates loadExtensions in the child.
	return ctx.modelRegistry.find(ref.provider, ref.id)?.api === VIRTUAL_MODEL_API;
}

export function cursorBridgeExtensionPath(): string | undefined {
	const packageDir = path.join(getAgentDir(), "extensions", "cursor-bridge");
	try {
		const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf-8")) as {
			pi?: { extensions?: unknown };
		};
		const entries = packageJson.pi?.extensions;
		if (!Array.isArray(entries)) return undefined;
		for (const entry of entries) {
			if (typeof entry !== "string") continue;
			const entryPath = path.resolve(packageDir, entry);
			if (fs.existsSync(entryPath)) return entryPath;
		}
	} catch {
		// Fall back to normal extension discovery below when cursor-bridge is
		// installed outside the conventional global-extension package layout.
	}
	return undefined;
}

export function modelExtensionOptions(ctx: ExtensionContext, ref: ModelRef): { loadExtensions?: boolean; extensionPath?: string } {
	if (ref.provider === "cursor-bridge") {
		const extensionPath = cursorBridgeExtensionPath();
		if (extensionPath) return { extensionPath };
	}
	return modelUsesExtensionRegisteredProvider(ctx, ref) ? { loadExtensions: true } : {};
}

/** The slice of pi's `ModelRegistry` that qualifying a bare model id reads. */
export interface BareModelRegistry {
	getAll(): Model<Api>[];
	getAvailable(): Model<Api>[];
}

/**
 * Qualify a bare frontmatter model id (`claude-haiku-4-5`) as `provider/id` before it
 * reaches a child's `--model`. Since pi 1.3.0 a bare id that several authenticated
 * providers offer is a hard "ambiguous across providers" error, where earlier pi
 * picked the first in catalog order. Prefers a provider with working credentials,
 * then catalog order, which restores the earlier behavior. Values that already
 * contain a `/`, and ids the registry does not know, are returned unchanged for
 * the child to resolve.
 */
export function qualifyBareModelId(registry: BareModelRegistry, model: string): string {
	if (model.includes("/")) return model;
	const lower = model.toLowerCase();
	const matches = (candidate: Model<Api>) => candidate.id.toLowerCase() === lower;
	try {
		const chosen = registry.getAvailable().find(matches) ?? registry.getAll().find(matches);
		return chosen ? `${chosen.provider}/${chosen.id}` : model;
	} catch {
		// A stale registry must not block the spawn; the child resolves the bare id.
		return model;
	}
}

export function resolveContextWindow(ctx: ExtensionContext, ref: ModelRef): number | undefined {
	return ctx.modelRegistry.find(ref.provider, ref.id)?.contextWindow;
}

/**
 * Cost for a role's usage. Prefers the per-response costs the child reported
 * (already summed in `usage.cost`), because each response is priced at its own
 * tier. Falls back to the registry rates over cumulative token totals only
 * when the child reported no cost; for tiered models that fallback prices the
 * summed tokens as one request and can overstate the cost.
 */
export function resolveModelCost(ctx: ExtensionContext, ref: ModelRef, usage: UsageStats): number | undefined {
	if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost > 0) return usage.cost;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	if (!model) return undefined;
	const cost = calculateCost(model, {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		cacheWrite1h: usage.cacheWrite1h,
		totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	return Number.isFinite(cost.total) && cost.total >= 0 ? cost.total : undefined;
}

export async function applyImplementingSelection(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	selection: { ref: ModelRef; thinking: ThinkingLevel },
	successNotice: string,
): Promise<void> {
	const model = ctx.modelRegistry.find(selection.ref.provider, selection.ref.id);
	if (!model) {
		ctx.ui.notify(`Model ${modelRefLabel(selection.ref)} not in registry; keeping current model.`, "warning");
		return;
	}
	const ok = await pi.setModel(model);
	if (!ok) {
		ctx.ui.notify(`No API key for ${modelRefLabel(selection.ref)}; keeping current model.`, "warning");
		return;
	}
	const settings = loadMoaConfig();
	saveMoaConfig({
		...settings,
		implementer: selection.ref,
		thinkingOverrides: { ...settings.thinkingOverrides, [modelRefLabel(selection.ref)]: selection.thinking },
	});
	pi.setThinkingLevel(selection.thinking);
	ctx.ui.notify(successNotice);
}
