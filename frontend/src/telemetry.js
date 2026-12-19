// Local events only. Never send browser errors, URLs, SDK objects or API data to a sink.
const stages = new Set([
    "bridge.create", "bridge.missing", "dashboard.load", "dashboard.ready",
    "onboarding.ready",
    "analytics.load", "analytics.export", "offers.list", "offers.read", "offers.create",
    "offers.update", "offers.status", "offers.delete", "offers.duplicate",
    "settings.read", "settings.save",
]);
const outcomes = new Set(["started", "ok", "failed", "warning"]);
let attemptId;

export function record(stage, outcome, requestId) {
    try {
        if (!stages.has(stage) || !outcomes.has(outcome)) return;
        attemptId ??= globalThis.crypto?.randomUUID?.();
        const supportId = typeof requestId === "string" &&
            /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId) ? requestId : undefined;
        console.info(JSON.stringify({
            timestamp: new Date().toISOString(),
            attemptId, stage, outcome, requestId: supportId,
        }));
    } catch { /* Browser logging is best effort, including in older webviews. */ }
}

// Keep merchant validation feedback without displaying arbitrary response text.
const validation = new Set([
    "Offer name is required", "Invalid offer type", "Shop ID is required",
    "Select at least one product", "Quantity breaks require at least one tier",
    "Bundle must require at least 1 item", "Another active offer exists for this product.",
    "Offer not found", "Shop not authenticated", "Failed to update status",
    "Failed to duplicate offer", "Internal server error",
]);

export function offerMessage(value, fallback) {
    if (typeof value !== "string" || value.length > 512) return fallback;
    const parts = value.split(", ");
    return parts.every(part => validation.has(part)) ? parts.join(", ") : fallback;
}
