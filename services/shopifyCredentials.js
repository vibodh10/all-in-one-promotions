import { canonicalShop, conflict, OnboardingError, unavailable } from "./identity.js";

const offline = "urn:shopify:params:oauth:token-type:offline-access-token";
const query = `query VerifyInstallation {
  shop { id myshopifyDomain }
  currentAppInstallation { id createdAt app { apiKey } accessScopes { handle } }
}`;

function expiry(base, seconds) {
    if (!Number.isSafeInteger(seconds) || seconds <= 0) throw unavailable();
    const date = new Date(base + seconds * 1000);
    if (!Number.isFinite(date.getTime())) throw unavailable();
    return date;
}

function checkStatus(response) {
    if (response.status === 429) {
        const seconds = Number(response.headers?.get("retry-after"));
        throw new OnboardingError("SHOPIFY_THROTTLED", 429,
            Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 2);
    }
    if (response.status === 403) throw new OnboardingError("SHOPIFY_PERMISSION", 403);
}

export function shopifyCredentials({ clientId, secret, requiredScopes, apiVersion, transport, now }) {
    async function post(shop, path, headers, body) {
        if (!canonicalShop(shop) || !clientId || !secret || !requiredScopes?.length) throw unavailable();
        try {
            const response = await transport("https://" + shop + path, {
                method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(6000),
            });
            checkStatus(response);
            return { response, data: await response.json().catch(() => null) };
        } catch (error) {
            if (error instanceof OnboardingError) throw error;
            throw unavailable();
        }
    }

    async function acquire(shop, { idToken, refreshToken }) {
        if (!!refreshToken === !!idToken) throw unavailable();
        const params = refreshToken
            ? { grant_type: "refresh_token", refresh_token: refreshToken }
            : {
                grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                subject_token: idToken,
                subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
                requested_token_type: offline, expiring: "1",
            };
        const base = now();
        const { response, data } = await post(shop, "/admin/oauth/access_token",
            { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
            new URLSearchParams({ client_id: clientId, client_secret: secret, ...params }));
        if (!response.ok) {
            if (response.status === 400 && refreshToken && data?.error === "invalid_grant")
                throw new OnboardingError("INVALID_GRANT", 401);
            if (response.status === 400 && idToken &&
                ["invalid_subject_token", "invalid_grant"].includes(data?.error))
                throw new OnboardingError("SESSION_INVALID", 401);
            throw unavailable();
        }
        if (![data?.access_token, data?.refresh_token].every(t => typeof t === "string" && t.trim()))
            throw unavailable();
        return {
            access_token: data.access_token, refresh_token: data.refresh_token,
            access_token_expires_at: expiry(base, data.expires_in),
            refresh_token_expires_at: expiry(base, data.refresh_token_expires_in),
            token_type: "expiring_offline",
        };
    }

    async function verify(shop, accessToken, { existing = false, priorInstallation } = {}) {
        if (!/^\d{4}-(01|04|07|10)$/.test(apiVersion)) throw unavailable();
        const { response, data } = await post(shop, `/admin/api/${apiVersion}/graphql.json`, {
            "Content-Type": "application/json", "X-Shopify-Access-Token": accessToken,
        }, JSON.stringify({ query }));
        if (response.status === 401) throw new OnboardingError("INVALID_GRANT", 401);
        if (data?.errors?.some?.(e => e?.extensions?.code === "ACCESS_DENIED"))
            throw new OnboardingError("SHOPIFY_PERMISSION", 403);
        if (data?.errors?.some?.(e => e?.extensions?.code === "THROTTLED"))
            throw new OnboardingError("SHOPIFY_THROTTLED", 429, 2);
        if (!response.ok || data?.errors?.length) throw unavailable();
        const store = data?.data?.shop;
        const install = data?.data?.currentAppInstallation;
        const started = Date.parse(install?.createdAt);
        if (!store || !install || typeof install.createdAt !== "string" || !Number.isFinite(started) ||
            !Array.isArray(install.accessScopes) || install.accessScopes.some(s => typeof s?.handle !== "string"))
            throw unavailable();
        if (store.myshopifyDomain !== shop || install.app?.apiKey !== clientId ||
            !/^gid:\/\/shopify\/Shop\/\d+$/.test(store.id) ||
            !/^gid:\/\/shopify\/AppInstallation\/\d+$/.test(install.id)) throw conflict();
        const granted = new Set(install.accessScopes.map(s => s.handle));
        if (requiredScopes.some(scope => !granted.has(scope) &&
            !(existing && (!priorInstallation || priorInstallation === install.id) && scope === "read_rollouts") &&
            !(scope.startsWith("read_") && granted.has("write_" + scope.slice(5)))))
            throw new OnboardingError("SHOPIFY_PERMISSION", 403);
        return { shopId: store.id, installationId: install.id, started, scope: [...granted].sort().join(",") };
    }

    return { acquire, verify };
}
