import { registerHooks } from "node:module";

const shimUrl = new URL("./cloudflare-workers-test-shim.mjs", import.meta.url).href;

// Node unit tests exercise the Worker entrypoint's request/response logic.
// This test-only resolver supplies inert base classes for Cloudflare's runtime
// built-in; it does not emulate Durable Objects, Containers, storage or bindings.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: shimUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
