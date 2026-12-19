import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { fixture, fault, response, reject, marker, shop, email, access, tokens, clean } from "./offline.js";

const offers = "routes/offers.js";
const billing = "routes/billing.js";
const cron = "routes/cron.js";
const webhooks = "routes/webhooks.js";
const tokenRow = async () => ({ rows: [{ access_token: access }] });

test("offer, store, analytics, settings and billing failures have safe bodies and correlated events", async () => {
    for (const [route, method, url, stage] of [
        ["offers", "get", "/offers", "storefront.offers"], ["offers", "get", "/", "offers.list"],
        ["offers", "post", "/:id/duplicate", "offers.duplicate"], ["offers", "get", "/:id", "offers.read"],
        ["offers", "post", "/", "offers.create"], ["offers", "put", "/:id", "offers.update"],
        ["offers", "patch", "/:id/status", "offers.status"], ["offers", "delete", "/:id", "offers.delete"],
        ["analytics", "post", "/event", "analytics.record"], ["analytics", "get", "/offers/:id", "analytics.offer"],
        ["analytics", "get", "/dashboard", "analytics.dashboard"], ["analytics", "get", "/export", "analytics.export"],
        ["storefrontAnalytics", "post", "/event", "storefront.event"], ["store", "get", "/defaults", "store.defaults"],
        ["settings", "get", "/", "settings.read"], ["settings", "post", "/", "settings.save"],
        ["billing", "get", "/current", "billing.current"], ["billing", "post", "/subscribe", "billing.subscribe"],
        ["billing", "get", "/callback", "billing.callback"], ["billing", "post", "/cancel", "billing.cancel"],
    ]) {
        const f = fixture();
        const input = stage === "offers.create"
            ? { body: { name: marker, products: [marker], type: "bundle", status: "active" } } : {};
        const r = await f.call("routes/" + route + ".js", method, url, input);
        assert.equal(r.statusCode, stage === "billing.callback" ? 302 : 500, stage);
        clean(r.headers);
        assert.equal(f.stages().at(-1), stage + "/failed");
        assert.equal(f.events().at(-1).requestId, r.getHeader("X-Oban-Request-Id"));
    }
});

test("an offline token and offer body stay private through validation, conflict, draft and failure", async () => {
    const f = fixture();
    f.pool.query = tokenRow;
    const invalid = await f.call(offers, "post", "/");
    assert.equal(invalid.statusCode, 400);
    assert.ok(invalid.body.error.includes("Offer name is required"));
    const body = { name: marker, products: [marker], type: "bundle", status: "active" };
    f.database.getOffers = async () => [body];
    assert.equal((await f.call(offers, "post", "/", { body })).statusCode, 400);
    body.status = "draft";
    assert.equal((await f.call(offers, "post", "/", { body })).statusCode, 500);
    let writes = 0;
    f.database.createOffer = async data => { writes++; return { ...data, id: "fixture" }; };
    f.database.getOfferById = async () => body;
    const r = await f.call(offers, "post", "/", { body });
    assert.equal(r.statusCode, 201);
    assert.ok(r.body.data.name === marker);
    assert.equal(writes, 1);
});

test("sink failure cannot duplicate an active offer, discount, email or test charge", async () => {
    const f = fixture();
    f.sink.info = f.sink.error = () => { throw fault(); };
    f.pool.query = async sql => sql.includes("shop_settings")
        ? { rows: [{ contact_email: email, email_notifications: true }] } : tokenRow();
    const body = { status: "active", name: marker, products: [marker], type: "bundle" };
    let inserts = 0, updates = 0, sends = 0, charges = 0, pending = 0;
    const mutations = [];
    f.database.getOffers = async () => [];
    f.database.createOffer = async data => { inserts++; return { ...data, id: "fixture" }; };
    f.database.updateOffer = async () => { updates++; };
    f.database.getOfferById = async () => body;
    f.fetch = async (_, opts) => {
        const { query, variables } = JSON.parse(opts.body);
        if (query.includes("StoreDefaults")) return response({ data: { shop: { id: marker, currencyCode: "GBP" } } });
        mutations.push(variables);
        return response({ data: { discountAutomaticAppCreate: {
            userErrors: [], automaticAppDiscount: { discountId: marker },
        } } });
    };
    f.mail = async () => { sends++; return { id: marker }; };
    const r = await f.call(offers, "post", "/", { body });
    assert.equal(r.statusCode, 201);
    assert.deepEqual([inserts, updates, mutations.length, sends], [1, 1, 2, 1]);
    assert.equal(mutations[1].automaticAppDiscount.functionHandle, "promotions-discount");
    f.sdk.rest.RestClient = class {
        async post() {
            charges++;
            return { body: { recurring_application_charge: { id: marker, confirmation_url: "https://example.invalid/" } } };
        }
    };
    f.database.savePendingCharge = async () => { pending++; };
    assert.equal((await f.call(billing, "post", "/subscribe")).statusCode, 200);
    assert.deepEqual([charges, pending], [1, 1]);
    const plans = (await f.call(billing, "get", "/plans")).body.data;
    assert.deepEqual(Object.values(plans).map(p => p.price), [0, 19, 49]);
    assert.deepEqual(Object.values(plans).map(p => p.features.maxOffers), [1, 10, -1]);
});

test("settings round trip preserves merchant preferences while logging no settings", async () => {
    const f = fixture();
    const settings = { contactEmail: email, showBranding: false, enableAnimations: true, emailNotifications: true, weeklyReports: false };
    let saved;
    f.pool.query = async (_, values) => { saved = [...values]; };
    const r = await f.call("routes/settings.js", "post", "/", { body: settings });
    assert.equal(r.body.success, true);
    assert.deepEqual(saved, [shop, ...Object.values(settings)]);
    f.pool.query = async () => ({ rows: [{ contact_email: email, show_branding: false,
        enable_animations: true, email_notifications: true, weekly_reports: false }] });
    assert.deepEqual({ ...(await f.call("routes/settings.js", "get", "/")).body }, settings);
});

test("GraphQL HTTP, payload and discount errors are bounded and preserve missing-discount handling", async () => {
    const f = fixture();
    f.pool.query = tokenRow;
    const lib = await f.load("utils/shopifyFunctions.js");
    for (const status of [401, 200]) {
        f.fetch = async () => response({ errors: [{ message: access, extensions: { marker } }] }, status);
        assert.equal((await f.call("routes/store.js", "get", "/defaults")).statusCode, 500);
        assert.equal(f.events().at(-2).stage, "graphql.request");
        assert.equal(f.events().at(-2).upstreamId, undefined);
        f.fetch = async () => response({ errors: [{ message: marker + " does not exist" }] }, status);
        await lib.deleteDiscount({ shop, accessToken: access }, [marker]);
        assert.equal(f.stages().at(-1), "discount.delete/skipped");
    }
    f.fetch = async () => response({ data: { discountAutomaticDelete: { userErrors: [{ message: access }] } } });
    await assert.rejects(lib.deleteDiscount({ shop, accessToken: access }, [marker]), /Failed to delete discount/);
    f.fetch = async () => response({ data: { currentAppInstallation: { accessScopes: [] } } });
    assert.equal(await lib.isDiscountSafeToPromote(shop, marker), true);
    f.fetch = reject;
    assert.equal(await lib.isDiscountSafeToPromote(shop, marker), false);
    f.events();
});

test("webhook signatures, privacy payloads and uninstall acknowledgement never log customer data", async () => {
    const f = fixture();
    const routes = (await f.load(webhooks)).default;
    const body = Buffer.from(JSON.stringify({ email, customer: { id: marker }, access }));
    const signed = key => createHmac("sha256", key).update(body).digest("base64");
    const handler = routes.route("post", "/customers/redact")[0];
    for (const signature of [marker, signed("different"), signed(marker)]) {
        const r = await f.call(webhooks, "", "", { get: () => signature, body }, { handler });
        assert.equal(r.statusCode, signature === signed(marker) ? 200 : 401);
        assert.equal(Boolean(r.next), signature === signed(marker));
    }
    for (const [url, stage] of [
        ["/customers/data_request", "privacy.request"], ["/customers/redact", "privacy.customer_redact"],
        ["/shop/redact", "privacy.shop_redact"],
    ]) {
        assert.equal((await f.call(webhooks, "post", url, { body })).statusCode, 200);
        assert.equal(f.stages().at(-1), stage + "/received");
        assert.equal((await f.call(webhooks, "post", url, { body: Buffer.from(marker) })).statusCode, 500);
    }
    f.pool.query = tokenRow;
    f.uninstall = async (domain, id) => {
        assert.equal(domain, shop);
        assert.equal(id, "gid://shopify/Shop/123");
    };
    const event = { body: Buffer.from(JSON.stringify({ myshopify_domain: shop, id: 123, email })),
        get: key => ({ "X-Shopify-Topic": "app/uninstalled", "X-Shopify-Shop-Domain": shop })[key] };
    assert.equal((await f.call(webhooks, "post", "/app/uninstalled", event)).statusCode, 200);
    assert.deepEqual(f.stages().slice(-2), ["webhook.uninstall/received", "webhook.uninstall/ok"]);
    assert.ok(f.events().every(e => !e.shopRef));
});

test("rotation rehearsal uses two isolated synthetic verifiers and never alters live verification", async () => {
    const keys = [marker + "-before", marker + "-after"];
    const body = Buffer.from(JSON.stringify({ email, shop }));
    const verifiers = await Promise.all(keys.map(async key => {
        const f = fixture({ env: { SHOPIFY_API_SECRET: key } });
        const handler = (await f.load(webhooks)).default.route("post", "/shop/redact")[0];
        return async signature => {
            const result = await f.call(webhooks, "", "", { body, get: () => signature }, { handler });
            return Boolean(result.next);
        };
    }));
    for (const [i, key] of [...keys, marker + "-unrelated"].entries()) {
        const signature = createHmac("sha256", key).update(body).digest("base64");
        const outcomes = await Promise.all(verifiers.map(check => check(signature)));
        assert.deepEqual(outcomes, [i === 0, i === 1]);
    }
});

test("refresh returns aggregate outcomes without identifiers, provider text or SQL parameters", async () => {
    const f = fixture();
    const url = "/refresh-expiring-tokens";
    const missing = fixture({ env: { CRON_SECRET: undefined } });
    assert.equal((await missing.call(cron, "get", url, { query: {} })).statusCode, 403);
    let calls = 0;
    f.pool.query = async sql => {
        assert.ok(!sql.includes("refresh_token,"));
        return { rows: Array(4).fill({ shop }) };
    };
    f.refresh = async (...args) => {
        assert.deepEqual(args, [shop]);
        if (++calls !== 3) throw fault();
        return access;
    };
    const r = await f.call(cron, "get", url);
    clean(r.body);
    assert.equal(r.statusCode, 200);
    assert.deepEqual([r.body.checked, r.body.refreshed, r.body.failed, calls], [4, 1, 3, 4]);
    assert.ok(f.stages().includes("cron.refresh/failed"));
    assert.ok(f.stages().includes("cron.refresh/ok"));
    f.pool.query = reject;
    assert.equal((await f.call(cron, "get", url)).statusCode, 500);
    assert.equal((await f.call(cron, "get", url, { query: { key: "wrong" } })).statusCode, 403);
});

test("mail recipients, provider replies, job statistics and nested exceptions stay out of logs", async () => {
    const f = fixture();
    await f.load("jobs/weeklyReports.js");
    f.pool.query = async sql => sql.includes("shop_settings")
        ? { rows: [{ shop, email }] } : { rows: [{ impressions: 53278141, metadata: marker }] };
    f.mail = async () => ({ data: { id: marker } });
    await f.job();
    assert.deepEqual(f.stages(), ["report.run/started", "report.delivery/ok", "report.run/ok"]);
    f.mail = async () => ({ error: fault() });
    await f.job();
    assert.ok(f.stages().includes("report.delivery/failed"));
    f.mail = reject;
    await f.job();
    assert.equal(f.stages().at(-1), "report.run/failed");
    assert.equal((await f.call(cron, "get", "/weekly-report")).statusCode, 500);
    const { sendEmail } = await f.load("utils/email.js");
    await assert.rejects(sendEmail(email, marker, marker));
    assert.equal(f.stages().at(-1), "email.delivery/failed");
    assert.ok(!JSON.stringify(f.events()).includes("53278141"));
});
