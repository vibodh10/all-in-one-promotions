import pool from "./db.js";
import { createOnboarding } from "../services/onboarding.js";

const mode = process.env.OBAN_ONBOARDING;
const pilot = new Set((process.env.OBAN_PILOT_SHOPS || "").split(",").map(s => s.trim()));
const service = createOnboarding({
    pool,
    clientId: process.env.SHOPIFY_API_KEY,
    secret: process.env.SHOPIFY_API_SECRET,
    apiVersion: "2026-10",
    requiredScopes: (process.env.SHOPIFY_SCOPES || "").split(",").map(s => s.trim()).filter(Boolean),
    transport: (url, init) => fetch(url, init),
    canAcquire: shop => mode === "all" || (mode === "pilot" && pilot.has(shop)),
    canRefresh: mode !== "paused",
});

export const { ensureOnboarded, uninstall } = service;
export const getValidOfflineAccessToken = shop => ensureOnboarded({ shop });
export const refreshOfflineToken = shop => ensureOnboarded({ shop, scheduled: true });
