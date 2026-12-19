import { failure, record } from "../utils/telemetry.js";
import express from "express";
import crypto from "crypto";
import { uninstall } from "../utils/tokenManager.js";
import { canonicalShop } from "../services/identity.js";

const router = express.Router();

/**
 * Verify Shopify webhook HMAC using the raw request body
 */
function verifyWebhook(req, res, next) {
    try {
        const hmac = req.get("X-Shopify-Hmac-Sha256");
        const digest = crypto
            .createHmac("sha256", process.env.SHOPIFY_API_SECRET)
            .update(req.body, "utf8")
            .digest("base64");

        if (!hmac || !crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac))) {
            record("webhook.verify", "rejected");
            return res.status(401).send("Invalid webhook signature");
        }

        next();
    } catch (err) {
        failure("webhook.verify", err);
        res.status(401).send("Webhook verification failed");
    }
}

/**
 * APP_UNINSTALLED
 * Shopify sends this when the merchant removes your app
 */
router.post("/app/uninstalled", verifyWebhook, async (req, res) => {
    try {
        record("webhook.uninstall", "received");
        const body = JSON.parse(req.body.toString("utf8"));
        const shop = canonicalShop(body.myshopify_domain);
        if (!shop || shop !== req.get("X-Shopify-Shop-Domain") ||
            req.get("X-Shopify-Topic") !== "app/uninstalled" ||
            !Number.isSafeInteger(body.id) || body.id <= 0) {
            record("webhook.uninstall", "rejected");
            return res.status(400).send("Invalid installation");
        }
        const time = Date.parse(req.get("X-Shopify-Triggered-At"));
        const event = crypto.createHash("sha256")
            .update(req.get("X-Shopify-Event-Id") || req.get("X-Shopify-Webhook-Id") || req.body)
            .digest("hex");
        await uninstall(shop, "gid://shopify/Shop/" + body.id, event,
            Number.isFinite(time) ? new Date(time) : null);
        record("webhook.uninstall", "ok");
        res.status(200).send("OK");
    } catch (err) {
        failure("webhook.uninstall", err);
        res.status(500).send("Error");
    }
});

/**
 * GDPR: Customer data request
 */
router.post("/customers/data_request", verifyWebhook, async (req, res) => {
    try {
        JSON.parse(req.body.toString("utf8"));
        record("privacy.request", "received");

        res.status(200).send("OK");
    } catch (err) {
        failure("privacy.request", err);
        res.status(500).send("Error");
    }
});

/**
 * GDPR: Customer data deletion
 */
router.post("/customers/redact", verifyWebhook, async (req, res) => {
    try {
        JSON.parse(req.body.toString("utf8"));
        record("privacy.customer_redact", "received");

        res.status(200).send("OK");
    } catch (err) {
        failure("privacy.customer_redact", err);
        res.status(500).send("Error");
    }
});

/**
 * GDPR: Shop data deletion
 */
router.post("/shop/redact", verifyWebhook, async (req, res) => {
    try {
        JSON.parse(req.body.toString("utf8"));
        record("privacy.shop_redact", "received");

        // TODO: delete shop data from DB if stored

        res.status(200).send("OK");
    } catch (err) {
        failure("privacy.shop_redact", err);
        res.status(500).send("Error");
    }
});

export default router;
