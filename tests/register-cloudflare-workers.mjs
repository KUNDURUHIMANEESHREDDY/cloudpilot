import { register } from "node:module";

// Node's test runner starts isolated test workers. Registering a loader keeps
// the Cloudflare built-in shim available in those workers as well.
register("./cloudflare-workers-loader.mjs", import.meta.url);
