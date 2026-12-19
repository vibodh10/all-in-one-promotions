import { failure, record, supportId } from "../utils/telemetry.js";
import express from "express";
import { sendWeeklyReports } from "../services/weeklyReports.js";
import pool from "../utils/db.js";
import { refreshOfflineToken } from "../utils/tokenManager.js";

const router = express.Router();

router.get("/process-offers", async (req, res) => {
    if (!process.env.CRON_SECRET?.trim() || req.query.key !== process.env.CRON_SECRET) {
        return res.status(403).send("Unauthorized");
    }

    return res.status(200).json({
        success: true,
        scheduler: "shopify",
        message:
            "Offer activation and expiry are handled by Shopify startsAt/endsAt; no database polling is required."
    });
});

router.get("/weekly-report", async (req, res) => {

    if (!process.env.CRON_SECRET?.trim() || req.query.key !== process.env.CRON_SECRET) {
        return res.status(403).send("Unauthorized");
    }

    try {
        await sendWeeklyReports();
        res.send("Reports sent");
    } catch (error) {
        failure("report.run", error);
        res.status(500).send("Failed");
    }

});

router.get("/refresh-expiring-tokens", async (req, res) => {
    if (!process.env.CRON_SECRET?.trim() || req.query.key !== process.env.CRON_SECRET) {
        return res.status(403).send("Unauthorized");
    }

    try {
        const tokens = await pool.query(`
            SELECT t.shop FROM shop_tokens t JOIN shops s USING(shop)
            LEFT JOIN merchant_onboarding m USING(shop)
            WHERE (m.status IS NULL OR m.status = 'active')
              AND t.access_token IS NOT NULL AND token_type = 'expiring_offline'
              AND refresh_token IS NOT NULL
              AND refresh_token_expires_at > NOW()
              AND refresh_token_expires_at <= NOW() + INTERVAL '14 days'
        `);

        const results = [];

        for (const row of tokens.rows) {
            try {
                await refreshOfflineToken(row.shop);

                record("cron.refresh", "ok");

                results.push({
                    refreshed: true
                });
            } catch (error) {
                failure("cron.refresh", error);

                results.push({
                    refreshed: false,
                    error: "Refresh failed"
                });
            }
        }

        return res.status(200).json({
            success: true,
            checked: tokens.rows.length,
            refreshed: results.filter(
                result => result.refreshed
            ).length,
            failed: results.filter(
                result => !result.refreshed
            ).length,
            results
        });
    } catch (error) {
        failure("cron.refresh", error);

        return res.status(500).json({
            success: false,
            error: "Refresh failed",
            supportId: supportId()
        });
    }
});

export default router;
