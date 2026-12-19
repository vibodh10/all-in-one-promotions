import "./utils/testBoundary.js";
import { requestContext, record, supportId } from "./utils/telemetry.js";

import "@shopify/shopify-api/adapters/node";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";

import { verifyRequest } from "./middleware/auth.js";

import offerRoutes, { storefrontRouter } from "./routes/offers.js";
import analyticsRoutes from "./routes/analytics.js";
import billingRoutes from "./routes/billing.js";
import webhookRoutes from "./routes/webhooks.js";
import { canonicalShop } from "./services/identity.js";
import storeRoutes from "./routes/store.js";
import settingsRoutes from "./routes/settings.js";
import cronRoutes from "./routes/cron.js";
import storefrontAnalytics from "./routes/storefrontAnalytics.js";
import onboardingRoutes from "./routes/admin.js";

const app = express();

app.use(requestContext);

// ✅ Webhooks: IMPORTANT — needs RAW body, so mount with express.raw
app.use("/api/webhooks", express.raw({ type: "*/*" }), webhookRoutes);

// ✅ Body parsers
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ limit: "1mb", extended: true }));

// ✅ Basic CORS (keep it simple)
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin) res.header("Access-Control-Allow-Origin", origin);
    res.header("Access-Control-Allow-Credentials", "true");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
    res.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
});

// ✅ CSP
app.use((req, res, next) => {
    const shopOrigin = canonicalShop(req.query.shop) ? `https://${req.query.shop}` : "";
    const csp = `
    default-src 'self' data: blob: https:;
    script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.shopify.com https://*.shopifycdn.com https:;
    style-src 'self' 'unsafe-inline' https:;
    img-src 'self' data: blob: https:;
    connect-src 'self' https://argus.shopifycloud.com https://*;
    frame-ancestors ${shopOrigin} https://admin.shopify.com;
    object-src 'none';
    base-uri 'self';
    `.replace(/\s{2,}/g, " ").trim();

    res.setHeader("Content-Security-Policy", csp);
    next();
});

// Health
app.get("/health", (req, res) => {
    res.status(200).json({ status: "healthy", timestamp: new Date().toISOString() });
});

// ✅ Auth routes
// Managed install. Retired callbacks must never become competing issuers.
app.get(["/auth", "/auth/callback"], (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.status(410).send("Open Oban again from Apps in Shopify Admin.");
});

// ✅ API routes (must include verifyRequest)
app.use("/api/store", verifyRequest, storeRoutes);
app.use("/api/offers", verifyRequest, offerRoutes);
app.use("/storefront", storefrontRouter);
app.use("/api/analytics", verifyRequest, analyticsRoutes);
app.use("/api/billing", verifyRequest, billingRoutes);
app.use("/api/settings", verifyRequest, settingsRoutes);
app.use("/cron", cronRoutes);
app.use("/storefront/analytics", storefrontAnalytics);
app.use("/api/onboarding", onboardingRoutes);


const frontend = path.join(path.dirname(fileURLToPath(import.meta.url)), "frontend", "dist");
app.use("/frontend/assets", express.static(path.join(frontend, "assets"), { redirect: false, index: false }));
const views = ["/", "/offers", "/offers/new", "/offers/:id/edit", "/analytics", "/settings"];
app.get([...views, ...views.map(view => "/frontend" + view)], (req, res) => {
    record("root.open", "received");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.sendFile(path.join(frontend, "index.html"));
});

// The Express default 404 echoes the requested path.
app.use((req, res) => res.status(404).send("Not found"));

// Error handler
app.use((err, req, res, next) => {
    // Do not pass an exception to Express's default handler, even when streaming.
    let status = 500;
    try {
        const value = err?.status;
        if (Number.isInteger(value) && value >= 400 && value <= 599) status = value;
    } catch { /* An exception may provide a throwing getter. */ }
    record("http.error", "failed", { error: err, status });
    if (res.headersSent) return res.destroy();
    res.status(status).json({
        error: { message: status < 500 ? "Request failed" : "Internal server error", status },
        code: "REQUEST_FAILED",
        supportId: supportId(),
    });
});

export default app;
