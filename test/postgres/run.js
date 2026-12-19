import { withCluster } from "./cluster.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fork } from "node:child_process";
import { httpFixture, signed } from "../http.js";
import { marker, shop as synthetic, clean } from "../offline.js";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createOnboarding } from "../../services/onboarding.js";

const migration = readFileSync(new URL("../../database/migrations/001_merchant_onboarding.sql", import.meta.url), "utf8");
const schema = `CREATE TABLE shops(shop text PRIMARY KEY, installed_at timestamptz DEFAULT now(),
    isgrandfathered boolean NOT NULL, plan text DEFAULT 'default');
    CREATE TABLE shop_tokens(shop text PRIMARY KEY, access_token text, refresh_token text, scope text,
        access_token_expires_at timestamptz, refresh_token_expires_at timestamptz,
        token_type text, migrated_at timestamptz, updated_at timestamptz);
    CREATE TABLE offers(shop text, untouched text);
    CREATE TABLE shop_settings(shop text, untouched text);`;
const shop = "fixture.myshopify.com";
const user = { shop, idToken: "canary-issued", issuedAt: Date.now(), bootstrap: true };
const active = { shop, scheduled: true };
const output = console.info;
const errors = console.error;
const logs = [];
console.info = console.error = (...args) => logs.push(args);
let passed = 0;
const ok = title => { process.stdout.write("PASS " + title + "\n"); passed++; };
const response = (data, status = 200) => ({ ok: status === 200, status, json: async () => data });
const fail = (task, status) => assert.rejects(task, error => error.status === status);
const runOther = async config => {
    const child = fork(new URL("competitor.js", import.meta.url), [], {
        env: { ...process.env }, windowsHide: true, execArgv: [], silent: true, timeout: 10000,
    });
    let message;
    child.on("message", value => { message = value; });
    child.send({ ...config, shop });
    const [code] = await once(child, "exit");
    assert.equal(code, 0);
    return message;
};

await withCluster(async (a, b, config) => {
    const query = (sql, args) => a.query(sql, args);
    const first = async sql => (await query(sql)).rows[0];
    const state = () => first("SELECT * FROM merchant_onboarding");
    const pair = () => first("SELECT * FROM shop_tokens");
    const merchant = () => first("SELECT * FROM shops");
    const clear = () => query("TRUNCATE shops,shop_tokens,merchant_onboarding");
    await query(schema);
    const ddl = await a.connect();
    try {
        await ddl.query("ALTER TABLE shop_tokens DROP CONSTRAINT shop_tokens_pkey");
        await assert.rejects(ddl.query(migration), /Missing required non-null unique shop key/);
        await ddl.query("ROLLBACK");
        await ddl.query("ALTER TABLE shop_tokens ADD PRIMARY KEY(shop)");
    } finally {
        ddl.release();
    }
    ok("migration aborts safely without both unique shop keys");
    await query(migration);
    assert.equal(await state(), undefined);
    await query("DROP TABLE merchant_onboarding");
    await query("INSERT INTO shops VALUES($1, '2020-01-01',false,'existing')", [shop]);
    await query("INSERT INTO offers VALUES($1,'existing')", [shop]);
    await query("INSERT INTO shop_settings VALUES($1,'existing')", [shop]);
    const original = await merchant();
    await query(migration);
    assert.deepEqual(await merchant(), original);
    ok("fresh and populated baseline migration");
    let serial = 0;
    let checks = 0;
    const grants = [];
    let intercept;
    let verifyOverride;
    let started = Date.now() - 600000;
    let installId = 9;
    const options = {
        clientId: "fixture", secret: "canary-secret", apiVersion: "2026-10", requiredScopes: ["read_products"],
        canAcquire: () => true,
        transport: async (url, init) => {
            assert.equal(init.redirect, "error");
            if (url.endsWith("/access_token")) {
                const form = Object.fromEntries(init.body);
                grants.push(form);
                if (intercept) {
                    const custom = await intercept(form);
                    if (custom) return custom;
                }
                serial++;
                return response({ access_token: "canary-access" + serial, refresh_token: "canary-refresh" + serial,
                    expires_in: 3600, refresh_token_expires_in: 7776000, scope: "write_products" });
            }
            checks++;
            assert.match(url, /\/admin\/api\/2026-10\/graphql.json$/);
            if (verifyOverride) return verifyOverride();
            return response({ data: {
                shop: { id: "gid://shopify/Shop/777", myshopifyDomain: new URL(url).hostname },
                currentAppInstallation: { app: { apiKey: "fixture" }, createdAt: new Date(started).toISOString(),
                    id: "gid://shopify/AppInstallation/" + installId, accessScopes: [{ handle: "write_products" }] },
            } });
        },
    };
    const create = (pool, overrides = {}) => createOnboarding({ ...options, pool, ...overrides });
    const one = create(a);
    const two = create(b);
    const ensure = one.ensureOnboarded;
    const prior = async () => { assert.deepEqual(await merchant(), original); };
    const expiry = async () => query(`UPDATE shop_tokens SET access_token_expires_at=now()-interval '1 minute',
        refresh_token_expires_at=now()+interval '10 days'`);

    await fail(ensure(active), 503);
    await fail(create(a, { canAcquire: () => false }).ensureOnboarded(user), 503);
    assert.equal(grants.length, 0);
    await ensure(user);
    await prior();
    assert.equal((await pair()).scope, "write_products");
    assert.equal((await state()).status, "active");
    assert.equal((await first("SELECT * FROM offers")).untouched, "existing");
    assert.equal((await first("SELECT * FROM shop_settings")).untouched, "existing");
    ok("shop only repaired without altering historic date, false entitlement, plan, settings or offers");
    await query("UPDATE shop_tokens SET access_token=NULL");
    await ensure(user);
    await prior();
    assert.equal(grants.length, 2);
    ok("null access repaired");
    await query("UPDATE shop_tokens SET refresh_token=NULL");
    await ensure(user);
    await prior();
    assert.equal(grants.length, 3);
    ok("partial pair recovered");
    await query("UPDATE shop_tokens SET refresh_token_expires_at=now()-interval '1 second'");
    await ensure(user);
    assert.equal(grants.length, 4);
    ok("expired refresh recovered using authorised exchange");
    await query("UPDATE shop_tokens SET token_type='offline',refresh_token=NULL,access_token_expires_at=NULL");
    const paused = create(a, { canAcquire: () => false, canRefresh: false });
    await paused.ensureOnboarded(user);
    assert.equal(grants.length, 4);
    await ensure(user);
    assert.equal(grants.at(-1).subject_token, user.idToken);
    await prior();
    ok("legacy launch migration gated by rollout and uses ID token");
    const recovered = await pair();
    await query("DELETE FROM shops");
    await fail(two.ensureOnboarded(active), 503);
    await fail(two.ensureOnboarded({ shop }), 503);
    await ensure(user);
    assert.deepEqual(await pair(), recovered);
    assert.equal((await merchant()).isgrandfathered, true);
    assert.equal(grants.length, 5);
    ok("orphan token verified and parent restored with original new-shop policy");
    await clear();
    await fail(ensure({ shop }), 503);
    await fail(ensure(active), 503);
    assert.equal(await state(), undefined);
    let release;
    let entered;
    const block = () => {
        const reached = new Promise(resolve => { entered = resolve; });
        intercept = () => new Promise(resolve => { release = resolve; entered(); });
        return reached;
    };
    const reached = block();
    const initial = ensure(user);
    await reached;
    assert.equal(await merchant(), undefined);
    assert.equal(await pair(), undefined);
    assert.deepEqual(await runOther(config), { status: 202, grants: 0 });
    await Promise.all(Array.from({ length: 8 }, () => fail(two.ensureOnboarded(user), 202)));
    await fail(two.ensureOnboarded(active), 202);
    assert.equal((await first("SELECT count(*) AS n FROM pg_stat_activity WHERE state='idle in transaction'")).n, "0");
    release();
    intercept = null;
    const fresh = await initial;
    assert.equal(grants.length, 6);
    assert.equal((await pair()).access_token, fresh);
    assert.equal((await state()).version, "1");
    assert.equal((await state()).credential_version, "1");
    assert.equal((await merchant()).isgrandfathered, true);
    const form = grants.at(-1);
    assert.equal(form.expiring, "1");
    assert.equal(form.subject_token_type, "urn:ietf:params:oauth:token-type:id_token");
    assert.equal(form.requested_token_type, "urn:shopify:params:oauth:token-type:offline-access-token");
    assert.equal(form.grant_type, "urn:ietf:params:oauth:grant-type:token-exchange");
    ok("empty launch, second process, parallel tabs and cron issue only once with no open SQL transaction");
    const unchanged = await pair();
    const previous = checks;
    assert.deepEqual(await runOther(config), { status: 200, grants: 0 });
    await ensure(user);
    assert.deepEqual(await pair(), unchanged);
    assert.equal((await state()).credential_version, "1");
    assert.equal(checks, previous + 1);
    assert.equal(grants.length, 6);
    ok("healthy verified reopen reuses credentials");
    await expiry();
    await fail(paused.ensureOnboarded(active), 503);
    await query("UPDATE merchant_onboarding SET retry_after=NULL");
    const refreshing = block();
    const job = two.ensureOnboarded(active);
    await refreshing;
    await fail(ensure(user), 202);
    await fail(ensure({ ...user, bootstrap: false }), 202);
    await fail(ensure({ shop }), 202);
    release();
    intercept = null;
    const renewed = await job;
    assert.equal(grants.at(-1).refresh_token, unchanged.refresh_token);
    assert.notEqual(renewed, fresh);
    assert.equal(await ensure(active), renewed);
    assert.equal(await ensure(user), renewed);
    assert.equal(grants.length, 7);
    ok("cron and interactive refresh race, paused writer and stale selection");
    await expiry();
    intercept = form => form.refresh_token ? response({ error: "invalid_grant" }, 400) : null;
    await ensure(user);
    intercept = null;
    assert.equal(grants.length, 9);
    ok("definitive invalid refresh falls back once");
    verifyOverride = () => {
        verifyOverride = null;
        return response({ error: "canary-denied" }, 401);
    };
    await ensure(user);
    assert.equal(grants.length, 10);
    ok("revoked access detected on launch");

    const past = () => new Date(Date.now() - 30000);
    const shopId = "gid://shopify/Shop/777";
    const old = await pair();
    const when = past();
    assert.equal(await one.uninstall(shop, shopId, "event1", when), true);
    assert.equal(await two.uninstall(shop, shopId, "event1", when), false);
    await fail(ensure({ shop }), 409);
    await fail(ensure(active), 409);
    await fail(ensure({ ...user, issuedAt: +when - 1000 }), 409);
    assert.deepEqual(await pair(), old);
    installId++;
    started = Date.now() - 15000;
    await ensure({ ...user, issuedAt: Date.now() });
    assert.equal((await state()).generation, "2");
    assert.equal(await two.uninstall(shop, shopId, "late", when), false);
    assert.equal(await one.uninstall(shop, shopId, "late2", new Date(+when + 3000)), false);
    assert.equal(await ensure({ shop }), (await pair()).access_token);
    assert.equal(await ensure(active), (await pair()).access_token);
    await fail(one.uninstall(shop, "gid://shopify/Shop/99", "bad", when), 409);
    ok("uninstall fences workers, duplicate and delayed events, stale sessions and confirmed reinstall");
    await expiry();
    const slow = block();
    const late = ensure(active);
    await slow;
    const at = new Date(Date.now() - 8000);
    await two.uninstall(shop, shopId, "event2", at);
    await fail(two.ensureOnboarded({ ...user, issuedAt: Date.now() }), 202);
    await query("UPDATE merchant_onboarding SET retry_after=NULL");
    intercept = null;
    installId++;
    started = Date.now() - 2000;
    const newest = await two.ensureOnboarded({ ...user, issuedAt: Date.now() });
    release();
    await fail(late, 409);
    assert.equal((await pair()).access_token, newest);
    assert.equal((await state()).generation, "3");
    ok("late grant after uninstall cannot overwrite newer reinstallation");
    const conflict = { ...user, shop: "conflict.myshopify.com" };
    await fail(ensure(conflict), 409);
    assert.equal((await first("SELECT count(*) AS n FROM shops")).n, "1");
    assert.equal((await first("SELECT count(*) AS n FROM shop_tokens")).n, "1");
    ok("second domain for same permanent identity held without creating a merchant");
    await clear();
    const expiryReached = block();
    const expired = ensure(user);
    await expiryReached;
    await query("UPDATE merchant_onboarding SET lease_until=now()-interval '1 second'");
    await fail(two.ensureOnboarded(user), 202);
    assert.equal((await state()).status, "uncertain");
    await fail(two.ensureOnboarded(active), 409);
    await fail(two.ensureOnboarded(user), 202);
    intercept = null;
    await query("UPDATE merchant_onboarding SET retry_after=now()-interval '1 second'");
    await fail(two.ensureOnboarded({ ...user, issuedAt: Date.now() - 60000 }), 401);
    const recovery = await two.ensureOnboarded({ ...user, issuedAt: Date.now() });
    release();
    await fail(expired, 409);
    assert.equal((await pair()).access_token, recovery);
    ok("crashed owner quarantined, expired owner loses write even after fresh authorised recovery");

    await clear();
    const beforeLoss = grants.length;
    intercept = () => { throw Error("canary-ambiguous-timeout"); };
    await fail(ensure(user), 503);
    intercept = null;
    assert.equal((await state()).status, "uncertain");
    await fail(ensure(user), 202);
    assert.equal(grants.length, beforeLoss + 1);
    assert.equal(await pair(), undefined);
    assert.equal(await merchant(), undefined);
    ok("uncertain remote response is not immediately replayed");
    for (const status of [403, 429, 503]) {
        await clear();
        verifyOverride = () => response({ error: "canary-provider" }, status);
        await fail(ensure(user), status);
        assert.equal(await pair(), undefined);
        assert.equal(await merchant(), undefined);
        assert.equal((await state()).status, "uncertain");
    }
    verifyOverride = null;
    ok("post-grant permission, throttle and server failures keep candidates private");

    const inject = (pool, hook) => ({
        query: (...args) => pool.query(...args),
        async connect() {
            const db = await pool.connect();
            return {
                query: async (sql, args) => hook(sql, () => db.query(sql, args)),
                release: discard => db.release(discard),
            };
        },
    });
    for (const failAt of ["INSERT INTO shop_tokens", "credential_version=credential_version"]) {
        await clear();
        const start = grants.length;
        let writes = 0;
        const broken = inject(a, (sql, run) => {
            if (new RegExp(failAt).test(sql)) {
                writes++;
                throw Error("canary-write");
            }
            return run();
        });
        await fail(create(broken).ensureOnboarded(user), 503);
        assert.equal(writes, 2);
        assert.equal(grants.length, start + 1);
        assert.equal(await merchant(), undefined);
        assert.equal(await pair(), undefined);
        assert.equal((await state()).status, "uncertain");
    }
    ok("rollback between merchant, credentials and activation, local retry only");
    await clear();
    let commits = 0;
    const start = grants.length;
    const lostAck = inject(a, async (sql, run) => {
        const value = await run();
        if (sql === "COMMIT" && ++commits === 2) throw Error("canary-commit");
        return value;
    });
    assert.equal(await create(lostAck).ensureOnboarded(user), (await pair()).access_token);
    assert.equal(grants.length, start + 1);
    assert.equal((await state()).version, "1");
    ok("lost commit acknowledgement resolved from durable operation ID");
    assert.equal(await one.uninstall(shop, shopId, "ambiguous", null), true);
    await fail(ensure(user), 409);
    assert.equal((await state()).status, "held");
    ok("ambiguous lifecycle evidence held for review");
    await clear();
    await ensure(user);
    const saved = await pair();
    verifyOverride = () => response({ errors: [{ extensions: { code: "ACCESS_DENIED" } }] });
    await fail(ensure(user), 403);
    assert.equal((await state()).status, "reauth");
    await fail(ensure({ shop }), 409);
    verifyOverride = null;
    await ensure(user);
    assert.deepEqual(await pair(), saved);
    ok("lost permission blocks background use and revalidation preserves the pair");

    await clear();
    intercept = () => ({ status: 429, headers: { get: () => "10" } });
    await fail(ensure(user), 429);
    await fail(ensure(user), 202);
    assert.equal(await merchant(), undefined);
    intercept = null;
    ok("rate-limited issuance respects provider retry window");
    await clear();
    const route = "/api/onboarding/ensure";
    const auth = () => ({ authorization: signed() });
    const disabled = await httpFixture(a, { OBAN_ONBOARDING: "pilot", OBAN_PILOT_SHOPS: shop });
    assert.equal((await disabled.request(route, auth(), {})).status, 503);
    assert.equal(await merchant(), undefined);
    assert.equal(await state(), undefined);
    const f = await httpFixture(a, { OBAN_ONBOARDING: "pilot", OBAN_PILOT_SHOPS: synthetic });
    let exchanges = 0, verifications = 0;
    f.fetch = async (url, init) => {
        if (url.endsWith("access_token")) {
            assert.equal(init.body.get("client_id"), marker);
            assert.ok(init.body.get("subject_token"));
            exchanges++;
            return response({ access_token: "canary-access", refresh_token: "canary-refresh",
                expires_in: 3600, refresh_token_expires_in: 7776000 });
        }
        verifications++;
        assert.equal(init.headers["X-Shopify-Access-Token"], "canary-access");
        return response({ data: {
            shop: { myshopifyDomain: synthetic, id: shopId },
            currentAppInstallation: { app: { apiKey: marker }, id: "gid://shopify/AppInstallation/" + installId,
                createdAt: new Date(started).toISOString(), accessScopes: [{ handle: "read_products" }] },
        } });
    };
    f.database.getOffers = async ({ shopId }) => {
        assert.equal(shopId, synthetic);
        return [];
    };
    f.database.getAnalyticsEvents = async () => [];
    const launch = await f.request(route, auth(), {});
    assert.equal(launch.status, 200);
    clean(launch);
    assert.equal(launch.parsed.ready, true);
    assert.ok(!launch.body.includes("canary-"));
    const dashboard = () => f.request("/api/analytics/dashboard", auth());
    assert.equal((await dashboard()).parsed.data.totalOffers, 0);
    assert.equal((await state()).credential_version, "1");
    assert.equal(exchanges, 1);
    assert.equal(verifications, 1);
    ok("real SDK, Express, PostgreSQL and mocked Shopify through pilot launch and dashboard");
    await query("DELETE FROM shop_tokens");
    assert.equal((await dashboard()).status, 200);
    assert.equal(exchanges, 2);
    await query("DELETE FROM shops");
    assert.equal((await dashboard()).status, 200);
    assert.equal((await merchant()).shop, synthetic);
    assert.equal(exchanges, 2);
    assert.equal(verifications, 3);
    ok("direct private request repairs either missing row once");
    const body = JSON.stringify({ id: 777, myshopify_domain: synthetic });
    const event = { "x-shopify-hmac-sha256": createHmac("sha256", marker).update(body).digest("base64"),
        "x-shopify-topic": "app/uninstalled", "x-shopify-event-id": "fixture-event",
        "x-shopify-shop-domain": synthetic, "x-shopify-triggered-at": new Date(Date.now() - 1500).toISOString() };
    for (let i = 0; i < 2; i++)
        assert.equal((await f.request("/api/webhooks/app/uninstalled", event, body)).status, 200);
    assert.equal((await state()).status, "uninstalled");
    started = Date.now() - 500;
    installId++;
    assert.equal((await f.request(route, auth(), {})).status, 200);
    assert.equal(exchanges, 3);
    assert.equal((await state()).generation, "2");
    f.events();
    ok("signed uninstall, duplicate delivery and fresh reinstall through real HTTP handlers");
    assert.ok(logs.length > 50);
    assert.doesNotMatch(JSON.stringify(logs), /canary|myshopify|gid:\/\//);
    ok("structured credential and SQL events contain no synthetic secrets");
});
console.info = output;
console.error = errors;
process.stdout.write(passed + " database checks passed. Disposable cluster removed.\n");
