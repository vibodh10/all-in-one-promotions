import { failure } from "../utils/telemetry.js";
import express from "express";
import { getStoreDefaults } from "../utils/shopifyStore.js";
import { shopifyGraphQL } from "../utils/shopifyFunctions.js";

const router = express.Router();

router.get("/defaults", async (req, res) => {
    try {

        const defaults = await getStoreDefaults(
            req.shop,
            req.accessToken,
            shopifyGraphQL
        );

        res.json(defaults);

    } catch (err) {
        failure("store.defaults", err);
        res.status(500).json({ error: "Failed to load store defaults" });
    }
});

export default router;
