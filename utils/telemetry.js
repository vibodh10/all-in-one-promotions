// Logs are constructed from a closed vocabulary. Never serialize a caller's object,
// message, stack, HTTP headers, request body, URL, or an SDK/DB response.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../package.json");
const context = new AsyncLocalStorage();
const localKey = randomBytes(32);
const stages = new Set([
    "onboarding.claim", "onboarding.verify", "onboarding.commit", "onboarding.ready",
    "onboarding.recover", "onboarding.failure", "onboarding.uninstall", "onboarding.pending",
    "server.ready", "server.fatal", "email.delivery", "http.error", "sdk.diagnostic", "root.open", "root.lookup",
    "root.auth_required", "root.frontend", "oauth.begin", "oauth.callback",
    "oauth.validate", "oauth.exchange", "oauth.token_write", "oauth.shop_write",
    "oauth.redirect", "identity.verify", "credential.lookup", "credential.reuse",
    "credential.refresh", "credential.save", "credential.missing", "credential.expired",
    "webhook.register", "webhook.verify", "webhook.uninstall", "privacy.request",
    "privacy.customer_redact", "privacy.shop_redact", "graphql.request",
    "discount.delete", "discount.visibility", "report.run", "report.delivery",
    "cron.refresh", "analytics.record", "analytics.offer", "analytics.dashboard",
    "analytics.export", "storefront.event", "storefront.offers", "store.defaults",
    "settings.read", "settings.save", "offers.list", "offers.duplicate", "offers.read",
    "offers.create", "offers.update", "offers.status", "offers.delete",
    "billing.current", "billing.subscribe", "billing.callback", "billing.cancel",
]);
const outcomes = new Set(["started", "ok", "failed", "rejected", "skipped", "warning", "received"]);
const sqlStates = new Set(["08001", "08006", "23502", "23503", "23505", "23514",
    "40001", "40P01", "42703", "42P01", "53300", "55P03", "57014", "57P01"]);
const networkErrors = new Set(["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT"]);

function pseudonym(purpose, value) {
    // No existing Shopify, cron or DB secret is reused for telemetry.
    const key = process.env.OBAN_LOG_HMAC_KEY;
    const shared = typeof key === "string" && key.length >= 32;
    const digest = createHmac("sha256", shared ? key : localKey)
        .update(purpose).update("\0").update(value).digest("hex").slice(0, 32);
    return (shared ? "v1." : "local.") + digest;
}

export function requestContext(req, res, next) {
    let ctx;
    try {
        ctx = { requestId: randomUUID(), start: performance.now() };
        res.setHeader("X-Oban-Request-Id", ctx.requestId);
    } catch { /* Continue processing even if correlation is unavailable. */ }
    // Do not wrap next() in the catch. It must run exactly once.
    return ctx ? context.run(ctx, next) : next();
}

export function supportId() {
    return context.getStore()?.requestId;
}

// Correlate an SDK-created authorization redirect with its callback without
// adding cookies or modifying OAuth state. This is never an identity check.
export function oauthAttempt(state) {
    try {
        const ctx = context.getStore();
        if (ctx) ctx.attemptId = typeof state === "string" && state.length > 0 && state.length <= 256
            ? pseudonym("attempt", state) : randomUUID();
    } catch { /* Telemetry must never interfere with authentication. */ }
}

export function bindVerifiedShop(shop) {
    try {
        const ctx = context.getStore();
        if (ctx && typeof shop === "string" && shop.length > 0 && shop.length <= 255) {
            ctx.shopRef = pseudonym("shop", shop.toLowerCase());
        }
    } catch { /* Omit the optional reference. */ }
}

export function record(stage, outcome, fields = {}) {
    try {
        if (!stages.has(stage) || !outcomes.has(outcome)) return;
        const ctx = context.getStore();
        const env = process.env.NODE_ENV;
        const sha = process.env.RAILWAY_GIT_COMMIT_SHA;
        const event = {
            timestamp: new Date().toISOString(),
            environment: ["production", "development", "test"].includes(env) ? env : "unknown",
            version,
            release: /^[0-9a-f]{40}$/.test(sha) ? sha.slice(0, 12) : undefined,
            stage, outcome,
            requestId: ctx?.requestId,
            attemptId: ctx?.attemptId,
            shopRef: ctx?.shopRef,
            elapsedMs: ctx ? Math.round(performance.now() - ctx.start) : undefined,
        };
        const { status, upstreamId, error } = fields;
        if (Number.isInteger(status) && status >= 100 && status <= 599) event.status = status;
        if (typeof upstreamId === "string" &&
            /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(-\d{10})?$/i.test(upstreamId)) {
            event.upstreamId = upstreamId;
        }
        if (outcome === "failed") {
            let code;
            try {
                code = error && Object.getOwnPropertyDescriptor(error, "code")?.value;
            } catch { /* Uninspectable exceptions use the generic class. */ }
            event.errorClass = "operation";
            if (sqlStates.has(code)) {
                event.sqlState = code;
                event.errorClass = "database";
            } else if (networkErrors.has(code)) {
                event.errorClass = "network";
            } else if (event.status) {
                event.errorClass = "http";
            }
        }
        const line = JSON.stringify(event);
        if (outcome === "failed") console.error(line);
        else console.info(line);
    } catch { /* A failed sink must not change business results or log its error. */ }
}

export function failure(stage, error) {
    record(stage, "failed", { error });
}

// The SDK preformats its message with arbitrary context, including OAuth data.
export const shopifyLogger = {
    level: 1, // Shopify API 9.x Warning and Error
    httpRequests: false,
    log(severity) {
        record("sdk.diagnostic", severity === 0 ? "failed" : "warning");
    },
};
