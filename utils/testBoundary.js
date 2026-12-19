// No test or development process may fall through to the deployed adapters.
// The isolated runner injects a pool directly and never imports live wiring.
const env = process.env;
if (env.NODE_ENV !== "production" || env.NODE_TEST_CONTEXT || env.JEST_WORKER_ID ||
    env.VITEST || env.CI || !env.DATABASE_URL?.trim()) {
    throw new Error("Live adapters disabled in tests. Use the offline fixture harness.");
}
if (/express|\*/i.test(env.DEBUG || "") || /--unhandled-rejections[= ]warn/.test(env.NODE_OPTIONS || "")) {
    throw new Error("Unsafe authentication diagnostics are enabled.");
}
