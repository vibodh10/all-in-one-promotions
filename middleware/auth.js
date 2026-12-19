import { bindVerifiedShop, failure, record, shopifyLogger, supportId } from "../utils/telemetry.js";
import { OnboardingError, verifiedIdentity } from "../services/identity.js";
import { ensureOnboarded } from "../utils/tokenManager.js";
import "@shopify/shopify-api/adapters/node";
import { shopifyApi, LATEST_API_VERSION } from "@shopify/shopify-api";

const scopes = (
    process.env.SHOPIFY_SCOPES
)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);


export const shopify = shopifyApi({
    logger: shopifyLogger,
    apiKey: process.env.SHOPIFY_API_KEY,
    apiSecretKey: process.env.SHOPIFY_API_SECRET,
    scopes,
    hostName: (process.env.HOST || "").replace(/https?:\/\//, ""),
    apiVersion: LATEST_API_VERSION,
    isEmbeddedApp: true,
});

async function authenticate(req, res, next, bootstrap) {
    res.setHeader("Cache-Control", "no-store");
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || "")?.[1];
    let identity;
    try {
        if (token) {
            const claims = await shopify.session.decodeSessionToken(token);
            identity = verifiedIdentity(claims, process.env.SHOPIFY_API_KEY, req.query.shop);
        }
    } catch (error) {
        failure("identity.verify", error);
    }
    if (!identity) {
        record("identity.verify", "rejected");
        return res.status(401).json({
            success: false, code: "SESSION_INVALID", error: "Open Oban in Shopify Admin.", supportId: supportId(),
        });
    }
    bindVerifiedShop(identity.shop);
    record("identity.verify", "ok");
    try {
        req.accessToken = await ensureOnboarded({ ...identity, idToken: token, bootstrap });
        req.shop = identity.shop;
    } catch (error) {
        const known = error instanceof OnboardingError;
        const status = known ? error.status : 503;
        if (known && error.retryAfter) res.setHeader("Retry-After", String(error.retryAfter));
        return res.status(!bootstrap && status === 202 ? 503 : status).json({
            success: false, code: known ? error.code : "ONBOARDING_UNAVAILABLE",
            error: "Shop connection is not ready.", supportId: supportId(),
        });
    }
    if (!bootstrap) return next();
    record("onboarding.ready", "ok");
    return res.status(200).json({ ready: true, supportId: supportId() });
}

export const verifyRequest = (req, res, next) => authenticate(req, res, next, false);
export const bootstrap = (req, res) => authenticate(req, res, null, true);
