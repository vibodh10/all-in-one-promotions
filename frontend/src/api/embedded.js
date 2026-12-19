import { record } from "../telemetry.js";

function deadline(task, ms) {
    let timer;
    return Promise.race([task, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Shopify session timeout")), ms);
    })]).finally(() => clearTimeout(timer));
}

export async function embeddedFetch(path, options = {}) {
    const target = new URL(path, window.location.origin);
    if (target.origin !== window.location.origin || !target.pathname.startsWith("/api/") ||
        target.username || target.password) throw new Error("Invalid API destination");
    const token = await deadline(window.shopify.idToken(), 5000);
    if (!token || typeof token !== "string") throw new Error("No Shopify session");
    const headers = new Headers(options.headers);
    headers.set("Authorization", "Bearer " + token);
    return fetch(target.href, { ...options, headers, redirect: "error", mode: "same-origin", cache: "no-store" });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function connectShop() {
    let retried = false;
    let remaining = 5;
    let support;
    if (typeof window.shopify?.idToken !== "function" ||
        (!window.shopify.config?.host && !new URLSearchParams(window.location.search).get("host"))) {
        record("bridge.missing", "warning");
        return { message: "Open Oban from Apps in Shopify Admin." };
    }
    record("bridge.create", "ok");
    try {
        for (;;) {
            const response = await embeddedFetch("/api/onboarding/ensure", {
                method: "POST", signal: AbortSignal.timeout(20_000),
            });
            const data = await response.json();
            support = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(data?.supportId)
                ? data.supportId : undefined;
            if (response.status === 200 && data?.ready === true) {
                record("onboarding.ready", "ok", support);
                return { ready: true };
            }
            if (response.status === 401 && !retried) {
                retried = true;
                continue;
            }
            if (response.status === 202 && remaining > 0) {
                const seconds = Math.max(1, Number(response.headers.get("retry-after")) || 1);
                if (seconds <= remaining) {
                    remaining -= seconds;
                    await wait(seconds * 1000);
                    continue;
                }
            }
            record("onboarding.ready", "failed", support);
            const messages = {
                401: "Reopen Oban from Apps in Shopify Admin.",
                403: "Ask the store owner to check app access in Shopify Admin.",
                409: "We could not verify this installation. Contact Oban support.",
                202: "The shop connection is still in progress. Try again shortly.",
                429: "Shopify is busy. Wait a moment and try again.",
            };
            return { message: messages[response.status] || "Could not connect to Shopify. Try again shortly.", support };
        }
    } catch {
        record("onboarding.ready", "failed", support);
        return { message: "Check your connection and reopen Oban in Shopify Admin.", support };
    }
}
