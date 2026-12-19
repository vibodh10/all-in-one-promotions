import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import net from "node:net";
import { createHmac } from "node:crypto";
import { httpFixture, signed } from "./http.js";
import { clean, fixture, marker, access, shop, tokens, fault, response, read } from "./offline.js";
import { shopifyCredentials } from "../services/shopifyCredentials.js";
import { restrictConnections } from "./postgres/cluster.js";

const bootstrap = "/api/onboarding/ensure";
const token = () => ({ authorization: signed() });
const active = { access_token: access, token_type: "expiring_offline", registered: true,
    status: "active", refresh_token: marker, access_token_expires_at: Date.now() + 3600000,
    refresh_token_expires_at: Date.now() + 86400000, verified_at: Date.now() };
const identity = {
    shop: { myshopifyDomain: shop, id: "gid://shopify/Shop/99" },
    currentAppInstallation: { id: "gid://shopify/AppInstallation/42", createdAt: "2026-01-01T00:00:00Z",
        app: { apiKey: marker }, accessScopes: [{ handle: "read_products" }] },
};
const remote = transport => shopifyCredentials({
    transport, now: Date.now, clientId: marker, secret: marker, requiredScopes: ["read_products"], apiVersion: "2026-10",
});

test("production wiring refuses development, unsafe diagnostics and missing configuration", async () => {
    for (const env of [{ NODE_ENV: "development" }, { NODE_ENV: "production", CI: "1" },
        { NODE_ENV: "production", DEBUG: "express:*" },
        { NODE_ENV: "production", NODE_OPTIONS: "--unhandled-rejections=warn" },
        { NODE_ENV: "production", DATABASE_URL: undefined }]) {
        const f = fixture({ guard: true, env: { DATABASE_URL: "postgres://prod.invalid/db", ...env } });
        await assert.rejects(f.load("app.js"), /disabled|diagnostics/);
        assert.equal(f.pools + f.dotenv + f.mailClients, 0);
    }
});

test("isolation rejects alternate destinations and sockets before connection", () => {
    const original = net.Socket.prototype.connect;
    const previous = globalThis.fetch;
    try {
        assert.throws(() => restrictConnections("localhost", 50000));
        assert.throws(() => restrictConnections("127.0.0.1", undefined));
        restrictConnections("127.0.0.1", 50000);
        for (const target of [undefined, { host: "127.0.0.1", port: 5432 },
            { host: "pool.invalid", port: 50000 }, { host: "::1", port: 50000 },
            { host: "127.0.0.1", port: 50000, path: "local" }])
            assert.throws(() => new net.Socket().connect(target), /Network denied/);
        assert.throws(() => fetch("https://invalid.example/"), /Network denied/);
    } finally {
        net.Socket.prototype.connect = original;
        globalThis.fetch = previous;
    }
});

test("real Express serves fresh launch and deep links without lookups, redirects or unsafe framing", async () => {
    let lookups = 0;
    const f = await httpFixture({ query: async () => { lookups++; throw fault(); } });
    for (const path of ["/", "/frontend", "/frontend/", "/frontend/offers/42/edit", "/offers/new", "/settings"]) {
        const result = await f.request(path + "?shop=" + shop + "&id_token=" + marker);
        assert.equal(result.status, 200);
        assert.equal(result.headers.location, undefined);
        assert.equal(result.headers["cache-control"], "no-store");
        assert.equal(result.headers["referrer-policy"], "no-referrer");
        assert.match(result.body, /shopify-api-key/);
        assert.match(result.headers["content-security-policy"], /https:\/\/canary9345\.myshopify\.com/);
        clean(result.body);
    }
    const unsafe = await f.request("/?shop=evil.invalid%3B%20script-src%20*");
    assert.doesNotMatch(unsafe.headers["content-security-policy"], /evil/);
    const actual = read("frontend/dist/index.html").match(/src="(\/frontend\/assets\/[^"]+\.js)"/)[1];
    assert.equal((await f.request(actual)).body, read(actual.slice(1).replace("frontend/", "frontend/dist/")));
    assert.equal((await f.request("/frontend/assets/index-obsolete.js")).status, 404);
    for (const path of ["/auth", "/auth/callback", "/auth/callback"]) {
        const result = await f.request(path + "?code=" + marker);
        assert.equal(result.status, 410);
        clean(result);
    }
    assert.equal(lookups, 0);
    f.events();
});

test("installed Shopify SDK and exact claims reject invalid identities before any query", async () => {
    let queries = 0;
    const f = await httpFixture({ query: async () => { queries++; throw fault(); } });
    const now = Math.floor(Date.now()/1000);
    for (const authorization of ["Bearer " + marker, signed({}, "none"), signed({}, "HS256", "wrong"),
        signed({ aud: "other" }), signed({ exp: now - 1 }), signed({ nbf: now + 2 }), signed({ iat: now + 2 }),
        signed({ exp: undefined }), signed({ nbf: undefined }), signed({ iat: undefined }),
        signed({ iss: "https://other.myshopify.com/admin" }), signed({ dest: "http://" + shop }),
        signed({ dest: "https://" + shop + ".invalid" }), signed({ dest: "https://" + shop + "/path" })]) {
        const result = await f.request(bootstrap, { authorization }, {});
        assert.equal(result.status, 401);
        clean(result);
        assert.ok(!result.body.includes(authorization));
    }
    assert.equal((await f.request(bootstrap + "?shop=other.myshopify.com", token(), {})).status, 401);
    assert.equal(queries, 0);
    const result = await f.request(bootstrap, token(), {});
    assert.equal(result.status, 503);
    assert.equal(queries, 1);
    clean(result);
    f.events();
});

test("private routes authenticate once and public storefront cannot onboard, write, or dispatch admin actions", async () => {
    let queries = 0;
    const f = await httpFixture({ query: async () => { queries++; return { rows: [active] }; } });
    assert.equal((await f.request("/api/billing/plans", token())).status, 200);
    assert.equal(queries, 1);
    assert.equal(f.stages().filter(s => s === "identity.verify/ok").length, 1);
    let created = 0;
    f.database.createOffer = async value => { created++; return { ...value, id: "1" }; };
    f.database.getOfferById = async () => ({ id: "1", status: "draft" });
    const body = { name: marker, products: ["123"], type: "bundle", status: "draft" };
    assert.equal((await f.request("/api/offers", token(), body)).status, 201);
    assert.equal(created, 1);
    assert.equal(queries, 2);
    assert.equal((await f.request("/api/offers", {}, body)).status, 401);
    assert.equal((await f.request("/storefront/", token(), body)).status, 404);
    assert.equal((await f.request("/storefront/1", token(), null, "DELETE")).status, 404);
    assert.equal((await f.request("/storefront/1", token())).status, 404);
    assert.equal(queries, 2);
    assert.equal(created, 1);
    const bad = await f.request(bootstrap, token(), '{"secret":"' + marker);
    assert.equal(bad.status, 400);
    clean(bad);
    f.events();
});

test("raw signed uninstall rejects mismatched headers and unauthenticated changes", async () => {
    let writes = 0;
    const f = await httpFixture({ connect: async () => { writes++; throw fault(); } });
    const body = JSON.stringify({ myshopify_domain: shop, id: 42, email: marker });
    const path = "/api/webhooks/app/uninstalled";
    const headers = { "x-shopify-shop-domain": shop, "x-shopify-topic": "app/uninstalled",
        "x-shopify-hmac-sha256": createHmac("sha256", marker).update(body).digest("base64") };
    assert.equal((await f.request(path, headers, body + " ")).status, 401);
    assert.equal((await f.request(path, { ...headers, "x-shopify-shop-domain": "wrong" }, body)).status, 400);
    assert.equal(writes, 0);
    const failure = await f.request(path, headers, body);
    assert.equal(failure.status, 500);
    clean(failure);
    assert.equal(writes, 1);
    f.events();
});

test("grant protocol rejects malformed pairs, invalid subjects and unsafe hosts, no blind retry", async () => {
    for (const bad of [{ ...tokens, refresh_token: "" }, { ...tokens, access_token: null },
        { ...tokens, expires_in: 0 }, { ...tokens, refresh_token_expires_in: -1 },
        { ...tokens, expires_in: "100" }, null]) {
        const api = remote(async () => response(bad));
        await assert.rejects(api.acquire(shop, { idToken: marker }), /ONBOARDING_UNAVAILABLE/);
    }
    let calls = 0;
    const api = remote(async (url, init) => {
        calls++;
        assert.equal(url, "https://" + shop + "/admin/oauth/access_token");
        assert.equal(init.body.get("subject_token"), marker);
        assert.equal(init.body.get("expiring"), "1");
        assert.equal(init.redirect, "error");
        return response({ error: "invalid_subject_token", detail: marker }, 400);
    });
    await assert.rejects(api.acquire("other.invalid", { idToken: marker }));
    await assert.rejects(api.acquire(shop, { idToken: marker }), /SESSION_INVALID/);
    assert.equal(calls, 1);
});

test("verification checks permanent domain, installation, app key, scopes and Shopify throttling", async () => {
    for (const [change, code] of [
        [v => { v.shop.myshopifyDomain = "other.myshopify.com"; }, 409],
        [v => { v.currentAppInstallation.app.apiKey = "wrong"; }, 409],
        [v => { v.currentAppInstallation.id = "99"; }, 409],
        [v => { v.currentAppInstallation.createdAt = null; }, 503],
        [v => { v.currentAppInstallation.accessScopes = []; }, 403],
    ]) {
        const data = structuredClone(identity);
        change(data);
        await assert.rejects(remote(async () => response({ data })).verify(shop, access), e => e.status === code);
    }
    for (const [status, expected] of [[429,429],[401,401],[403,403],[500,503]]) {
        const api = remote(async () => response({ error: marker }, status));
        await assert.rejects(api.verify(shop, access), err => { clean(err); return err.status === expected; });
    }
});

test("native ESM server startup with synthetic configuration opens no sockets or external services", () => {
    const env = { NODE_ENV: "production", SHOPIFY_API_KEY: marker, SHOPIFY_API_SECRET: marker,
        SHOPIFY_SCOPES: "read_products", VITE_SHOPIFY_API_KEY: marker, RESEND_API_KEY: marker,
        HOST: "app.invalid", DATABASE_URL: "postgres://unused.invalid/never", PORT: "37891" };
    for (const key of ["SystemRoot", "WINDIR", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
    const script = `
        const net = require("node:net");
        let unexpected = 0, startup = 0;
        const deny = () => { unexpected++; throw Error("Network disabled"); };
        net.Socket.prototype.connect = globalThis.fetch = require("node:dns").lookup = deny;
        require("pg").Pool.prototype.connect = deny;
        require("dotenv").config = deny;
        net.Server.prototype.listen = function(port, host, ready) {
            if (port !== "37891" || host !== "0.0.0.0") throw Error("Unexpected server");
            startup++;
            ready();
            return this;
        };
        import("./index.js").then(({ default: app }) => {
            if (!app || unexpected || startup !== 1) process.exitCode = 1;
        }).catch(() => { process.exitCode = 1; });
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
        env, encoding: "utf8", windowsHide: true, timeout: 15000,
    });
    clean([result.stdout, result.stderr]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /server.ready/);
});

test("scope transition preserves previously authorised storefront fallback and checks new installations", async () => {
    const api = shopifyCredentials({
        clientId: marker, secret: marker, requiredScopes: ["read_products", "read_rollouts"],
        apiVersion: "2026-10", now: Date.now, transport: async () => response({ data: identity }),
    });
    await assert.rejects(api.verify(shop, access), e => e.status === 403);
    const result = await api.verify(shop, access, { existing: true });
    assert.equal(result.scope, "read_products");
});

test("offer edit, activation, storefront visibility, pause and deletion retain Shopify discount semantics", async () => {
    const f = await httpFixture({
        query: async sql => ({ rows: sql.includes("shop_settings") ? [{ show_branding: false }] : [active] }),
    });
    let offer = { id: "10", name: "Synthetic", products: ["42"], type: "quantity_break", status: "draft",
        tiers: [{ quantity: 2, discount: 10 }] };
    const actions = [];
    f.database.getOffers = async () => offer?.status === "active" ? [offer] : [];
    f.database.getOfferById = async () => offer;
    f.database.updateOffer = async (id, patch) => {
        assert.equal(id, "10");
        offer = { ...offer, ...patch };
        return offer;
    };
    f.database.deleteOffer = async (id, domain) => {
        assert.equal(domain, shop);
        assert.equal(id,"10");
        offer = null;
    };
    f.fetch = async (_, init) => {
        const { query, variables } = JSON.parse(init.body);
        if (query.includes("StoreDefaults")) return response({ data: { shop: { id: "gid://shopify/Shop/42" } } });
        if (query.includes("CurrentAppScopes"))
            return response({ data: { currentAppInstallation: { accessScopes: [] } } });
        if (query.includes("metafieldsSet")) {
            actions.push("meta");
            return response({ data: { metafieldsSet: { userErrors: [] } } });
        }
        if (query.includes("discountAutomaticAppCreate")) {
            assert.equal(variables.automaticAppDiscount.functionHandle, "promotions-discount");
            actions.push("create");
            return response({ data: { discountAutomaticAppCreate: { userErrors: [],
                automaticAppDiscount: { discountId: "gid://shopify/DiscountAutomaticNode/1" } } } });
        }
        if (query.includes("discountAutomaticDelete")) {
            actions.push("delete");
            return response({ data: { discountAutomaticDelete: { userErrors: [] } } });
        }
        throw fault();
    };
    const api = "/api/offers/10";
    const update = async name => f.request(api, token(), { name }, "PUT");
    const change = status => f.request(api + "/status", token(), { status }, "PATCH");
    assert.equal((await update("Edited")).status, 200);
    assert.equal(offer.name, "Edited");
    assert.equal((await change("active")).status, 200);
    assert.equal((await update("Updated")).status, 200);
    const publicView = await f.request("/storefront/offers?shop=" + shop + "&productId=42");
    assert.equal(publicView.parsed.offers.length, 1);
    assert.equal(publicView.parsed.settings.show_branding, false);
    assert.equal((await change("paused")).status, 200);
    assert.equal(offer.status, "paused");
    assert.equal((await f.request(api, token(), null, "DELETE")).status, 200);
    assert.equal(offer, null);
    assert.deepEqual(actions, ["meta","create","delete","meta","create","delete","delete"]);
    f.events();
});
