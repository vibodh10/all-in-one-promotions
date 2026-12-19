import { credentialStore } from "./credentialStore.js";
import { shopifyCredentials } from "./shopifyCredentials.js";
import { canonicalShop, conflict, OnboardingError, pending, unavailable } from "./identity.js";
import { failure, record } from "../utils/telemetry.js";

const buffer = 5 * 60_000;
const day = 24 * 3600_000;
const timestamp = value => value ? new Date(value).getTime() : 0;

export function createOnboarding(options) {
    const { pool, clientId, now = Date.now, canAcquire = () => false, canRefresh: refreshEnabled = true } = options;
    const db = credentialStore(pool, clientId);
    const api = shopifyCredentials({ ...options, now });

    function decide(row, shop, idToken, scheduled, bootstrap, issuedAt) {
        if (row.status === "held" ||
            (idToken && row.last_uninstall && !(issuedAt > timestamp(row.last_uninstall)))) throw conflict();
        if (!idToken && ["uninstalled", "uncertain", "reauth"].includes(row.status)) throw conflict();
        const delay = timestamp(row.retry_after) - now();
        if (delay > 0) throw pending(Math.ceil(delay / 1000));
        if (!row.registered && !canAcquire(shop)) throw unavailable();
        const acquire = () => {
            if (!idToken || !canAcquire(shop)) throw unavailable();
            return "exchange";
        };
        if (row.status === "uninstalled") return acquire();
        if (row.status === "uncertain") {
            // An earlier issuer may have rotated the grant. Limit reacquisition to
            // a fresh session after the cooling period, never a waiting background job.
            if (issuedAt <= timestamp(row.retry_after)) throw new OnboardingError("SESSION_INVALID", 401);
            return acquire();
        }
        if (!row.access_token?.trim()) return acquire();
        const expiring = row.token_type === "expiring_offline";
        const refreshUntil = timestamp(row.refresh_token_expires_at);
        const canRefresh = expiring && row.refresh_token?.trim() && refreshUntil > now();
        const valid = timestamp(row.access_token_expires_at) > now() + buffer;
        if (scheduled) {
            if (!row.registered || !canRefresh) throw unavailable();
            return refreshUntil <= now() + 14 * day || !valid ? "refresh" : "reuse";
        }
        if (!idToken && !row.registered) throw unavailable();
        if (!expiring) {
            // Preserve existing storefront service. Only a verified embedded
            // session may transition a legacy merchant to an expiring pair.
            if (idToken && canAcquire(shop)) return "exchange";
            if (row.refresh_token || row.access_token_expires_at) throw unavailable();
            return idToken && (row.status !== "active" || bootstrap) ? "verify" : "reuse";
        }
        if (!canRefresh) return acquire();
        if (!valid) return "refresh";
        if (!idToken) return "reuse";
        if (bootstrap || !row.registered || row.status !== "active" ||
            timestamp(row.verified_at) < now() - 5 * 60_000) return "verify";
        return "reuse";
    }

    async function persist(shop, claim, pair, identity, replace) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await db.commit(shop, claim, pair, identity, replace);
                return;
            } catch (err) {
                if (err instanceof OnboardingError) throw err;
                if (err?.code === "23505") throw conflict();
                // Read back after e.g. a lost COMMIT acknowledgement. Only retry
                // the same fenced database write, never the external grant.
                const current = await db.snapshot(shop);
                if (current.last_commit === claim.owner && current.status === "active") return;
                if (current.owner_id !== claim.owner || attempt) throw err;
            }
        }
    }

    async function ensureOnboarded({ shop, idToken, issuedAt, bootstrap = false, scheduled = false }) {
        if (!canonicalShop(shop) || !clientId || (scheduled && idToken) ||
            (idToken && (!Number.isSafeInteger(issuedAt) || issuedAt <= 0))) throw conflict();
        const choose = row => decide(row, shop, idToken, scheduled, bootstrap, issuedAt);
        let claim;
        let issued = false;
        let received = false;
        let stage = "credential.lookup";
        try {
            const initial = await db.snapshot(shop);
            if (!initial.owner_id && choose(initial) === "reuse") {
                record("credential.reuse", "ok");
                return initial.access_token;
            }
            stage = "onboarding.claim";
            claim = await db.claim(shop, choose);
            let { row, action } = claim;
            if (action === "reuse") return row.access_token;
            record(stage, "ok");
            let pair = row;
            let identity;
            for (;;) {
                try {
                    if (action !== "verify") {
                        if (action === "refresh" && !refreshEnabled) throw unavailable();
                        await db.assertOwner(shop, claim);
                        stage = action === "refresh" ? "credential.refresh" : "oauth.exchange";
                        record(stage, "started");
                        issued = true;
                        pair = await api.acquire(shop, action === "refresh"
                            ? { refreshToken: row.refresh_token } : { idToken });
                        received = true;
                        record(stage, "ok");
                    }
                    stage = "onboarding.verify";
                    identity = await api.verify(shop, pair.access_token, {
                        // Older installs can lack rollout visibility. They already
                        // have a scope-aware storefront fallback.
                        existing: row.registered && !!row.access_token && !row.last_uninstall,
                        priorInstallation: row.installation_gid,
                    });
                    record(stage, "ok");
                    break;
                } catch (error) {
                    if (received || error.code !== "INVALID_GRANT" || action === "exchange" || !idToken || !canAcquire(shop))
                        throw error;
                    record("onboarding.recover", "started");
                    action = "exchange"; // at most one fresh, authorised exchange
                }
            }
            stage = "onboarding.commit";
            await persist(shop, claim, pair, identity, action !== "verify");
            record(stage, "ok");
            return pair.access_token;
        } catch (error) {
            if (error instanceof OnboardingError && error.status === 202) {
                record("onboarding.pending", "started");
                throw error;
            }
            failure(stage, error);
            if (claim?.owner) {
                const denied = error instanceof OnboardingError && error.status === 409;
                const ambiguous = received || issued && !(error instanceof OnboardingError &&
                    ["INVALID_GRANT","SESSION_INVALID","SHOPIFY_THROTTLED","SHOPIFY_PERMISSION"].includes(error.code));
                const rejected = error instanceof OnboardingError &&
                    ["INVALID_GRANT", "SHOPIFY_PERMISSION"].includes(error.code);
                const status = denied ? "held" : ambiguous ? "uncertain" : rejected ? "reauth" : null;
                try {
                    await db.abandon(shop, claim, status, Math.max(ambiguous ? 30 : 0, error.retryAfter || 0));
                } catch (releaseError) {
                    failure("onboarding.failure", releaseError); // lease still fences this attempt
                }
                if (ambiguous && !denied && ![403, 429].includes(error.status))
                    throw new OnboardingError("ONBOARDING_UNAVAILABLE", 503, 30);
            }
            if (error instanceof OnboardingError && error.code !== "INVALID_GRANT") throw error;
            throw unavailable();
        }
    }

    return { ensureOnboarded, uninstall: db.uninstall };
}
