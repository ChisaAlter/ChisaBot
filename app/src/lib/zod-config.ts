import { z } from "zod";

// zod v4 JIT-compiles object parsers with `new Function` and probes eval support
// with `new Function("")`. Under the app's strict CSP (`script-src 'self' blob:
// 'wasm-unsafe-eval'`) both are blocked and the probe fires a
// `securitypolicyviolation` event. `jitless` disables JIT compilation and skips
// the probe. zod stores this flag on `globalThis.__zod_globalConfig`, so every
// zod instance in the page (including copies bundled inside dependencies) sees it.
z.config({ jitless: true });
