// Route bundles and instrumentation must observe the same process lifetime.
const KEY = Symbol.for("lh.antigravity.shutdown");
const host = globalThis as typeof globalThis & { [KEY]?: AbortController };
const controller = host[KEY] ??= new AbortController();

export const antigravityShutdown = controller.signal;
export function stopAntigravity(): void { controller.abort(); }
