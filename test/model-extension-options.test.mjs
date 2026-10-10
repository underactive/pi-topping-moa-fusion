import assert from "node:assert/strict";

import {
	modelExtensionOptions,
	modelUsesExtensionRegisteredProvider,
} from "../src/moa/modelRuntime.ts";

// Mirror a real child environment. claude-bridge is a native extension provider, so it
// shows up in getRegisteredProviderIds(). litellm-auto/custom-router never do: an
// extension registered them via registerVirtualModel, which keys a separate
// virtual-model map and leaves the provider out of getRegisteredProviderIds(). They
// exist only through find(), as models whose api === "pi-virtual".
const registry = {
	getRegisteredProviderIds: () => ["claude-bridge"],
	find: (provider, id) => {
		if (provider === "litellm-auto") return { provider, id, api: "pi-virtual" };
		if (provider === "custom-router") return { provider, id, api: "pi-virtual" };
		if (provider === "claude-bridge") return { provider, id, api: "anthropic", contextWindow: 200_000 };
		return { provider, id, api: provider };
	},
};
const ctx = { modelRegistry: registry };

const litellm = { provider: "litellm-auto", id: "auto" };
const claudeBridge = { provider: "claude-bridge", id: "claude-fable-5-1" };
const builtin = { provider: "openai", id: "gpt-5.5" };

// A virtual model's provider never lands in getRegisteredProviderIds(), so the child
// must load extensions or `--model litellm-auto/auto` dies with "Model not found".
assert.equal(modelUsesExtensionRegisteredProvider(ctx, litellm), true);
assert.deepEqual(modelExtensionOptions(ctx, litellm), { loadExtensions: true });

// Not hardcoded to one provider name: any extension-registered virtual model opts in.
assert.deepEqual(modelExtensionOptions(ctx, { provider: "custom-router", id: "auto" }), {
	loadExtensions: true,
});

// Native extension providers keep loading extensions in the child.
assert.equal(modelUsesExtensionRegisteredProvider(ctx, claudeBridge), true);
assert.deepEqual(modelExtensionOptions(ctx, claudeBridge), { loadExtensions: true });

// Built-in providers need no extensions, so the child stays on a plain --no-extensions.
assert.equal(modelUsesExtensionRegisteredProvider(ctx, builtin), false);
assert.deepEqual(modelExtensionOptions(ctx, builtin), {});

// A model missing from the registry must not be mistaken for a virtual one.
assert.equal(modelUsesExtensionRegisteredProvider(ctx, { provider: "ghost", id: "x" }), false);
