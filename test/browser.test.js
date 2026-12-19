import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { tokenize } from "espree";
import { fixture, read, reject, marker, shop, access, fault, clean } from "./offline.js";

const flush = () => new Promise(resolve => setImmediate(resolve));
const browser = () => fixture({ browser: true });
const main = "frontend/src/main.jsx";

test("browser startup and adapter never print the launch URL, public ID, SDK or API response", async () => {
    const f = browser();
    const client = await f.load("frontend/src/api/axios.js");
    f.fetch = async (url, init) => {
        assert.equal(init.headers.get("authorization"), "Bearer " + marker);
        assert.equal(init.redirect, "error");
        return { ok: true, json: async () => ({ ready: true, access, marker }),
            headers: new Map([["set-cookie", marker]]), status: 200, statusText: marker };
    };
    await f.load(main);
    await flush();
    const req = await f.intercept({ url: "/fixture" });
    const result = await req.adapter({ baseURL: "/api", url: "/" + marker, headers: { Authorization: access } });
    assert.ok(result.data.access === access);
    assert.deepEqual(f.stages(), ["bridge.create/ok", "onboarding.ready/ok"]);
    assert.ok(client.default);
    const failed = browser();
    failed.bridge = () => { throw fault(); };
    await failed.load(main);
    await flush();
    assert.deepEqual(failed.stages(), ["bridge.create/ok", "onboarding.ready/failed"]);
});

test("only bootstrap retries pending or invalid session and mutations cannot leave this origin", async () => {
    const f = browser();
    const { connectShop, embeddedFetch } = await f.load("frontend/src/api/embedded.js");
    let tokens = 0;
    f.bridge = async () => marker + ++tokens;
    const statuses = [401, 202, 200, 401, 401, 401];
    f.fetch = async (url, init) => {
        assert.equal(init.headers.get("authorization"), "Bearer " + marker + tokens);
        return { status: statuses.shift(), json: async () => ({ ready: true, supportId: marker }),
            headers: new Map([["retry-after","1"]]) };
    };
    assert.equal((await connectShop()).ready, true);
    assert.equal(tokens, 3);
    assert.equal((await embeddedFetch("/api/offers", { method: "POST" })).status, 401);
    assert.equal(tokens, 4);
    const failure = await connectShop();
    clean(failure);
    assert.ok(failure.message);
    assert.equal(tokens, 6);
    for (const url of ["https://invalid.example/api/test", "//other.invalid/api/", "/api/../unsafe"])
        await assert.rejects(embeddedFetch(url), /Invalid API destination/);
    assert.equal(tokens, 6);
    f.fetch = async () => ({ status: 202, headers: new Map(), json: async () => ({}) });
    assert.ok((await connectShop()).message);
    assert.equal(tokens, 12);
});

test("browser error and validation messages use closed vocabularies, including when logging fails", async () => {
    const f = browser();
    const { record, offerMessage } = await f.load("frontend/src/telemetry.js");
    const id = randomUUID();
    record("offers.read", "failed", fault());
    record("dashboard.ready", "ok", id);
    record(marker, "ok", marker);
    record("offers.read", marker);
    record("settings.save", "failed", marker);
    const events = f.events();
    assert.equal(events.length, 3);
    assert.equal(events[1].requestId, id);
    assert.equal(events[0].requestId, undefined);
    assert.ok(events.every(e => e.attemptId && e.attemptId === events[0].attemptId));
    const valid = "Offer name is required, Select at least one product";
    assert.equal(offerMessage(valid, "fallback"), valid);
    for (const value of [access, valid + ", " + marker, fault(), null, { error: marker }]) {
        assert.equal(offerMessage(value, "fallback"), "fallback");
    }
    f.sink.info = () => { throw fault(); };
    await f.load(main);
});

test("JSX page effects protect nested exceptions and the raw offer response, including dashboard readiness", async () => {
    for (const [name, stage] of Object.entries({
        Dashboard: "dashboard.load", OfferEdit: "offers.read", OfferList: "offers.list",
        Settings: "settings.read", Analytics: "analytics.load",
    })) {
        const f = browser();
        const { default: render } = await f.load("frontend/src/pages/" + name + ".jsx");
        render();
        for (const effect of f.effects) effect();
        await flush();
        assert.ok(f.stages().includes(stage + "/failed"), name);
        assert.ok(!f.stages().includes("dashboard.ready/ok"));
        if (name === "Dashboard") assert.ok(!f.stages().some(s => s.includes("migration.")));
        clean(f.states);
        const id = randomUUID();
        f.api.get = async () => ({
            headers: { "x-oban-request-id": id, token: access }, data: { data: { name: marker, access } },
        });
        for (const effect of f.effects) effect();
        await flush();
        const events = f.events();
        if (name === "Dashboard") {
            assert.equal(events.at(-1).stage, "dashboard.ready");
            assert.equal(events.at(-1).requestId, id);
        }
    }
});

test("storefront and Liquid fetch failures retain fallbacks without printing errors", async () => {
    const f = browser();
    const root = { dataset: { variantId: marker, productGid: marker, shop }, style: {} };
    const window = { Shopify: { shop }, ShopifyAnalytics: { meta: { product: { id: marker } } } };
    const context = { window, console: f.sink, fetch: reject, document: { getElementById: () => root } };
    vm.runInNewContext(read("extensions/storefront-widget.js"), context);
    await window.SmartOffers.trackEvent("offer_view", marker, { access });
    const liquid = read("extensions/offer-widget/blocks/offer-widget.liquid");
    const script = liquid.match(/<script>([\s\S]*?)<\/script>/)[1];
    vm.runInNewContext(script, context);
    await flush();
    assert.equal(root.style.display, "none");
    assert.equal(f.logs.length, 0);
});

function files(directory) {
    const url = new URL("../" + directory + "/", import.meta.url);
    return readdirSync(url, { withFileTypes: true }).flatMap(entry => {
        const file = directory + "/" + entry.name;
        return entry.isDirectory() ? files(file) : [file];
    });
}

test("runtime code contains no direct console, stream output or exception forwarding outside approved sinks", () => {
    const sources = ["app.js", "index.js", "shopify.js", "extensions/storefront-widget.js",
        ...["middleware", "jobs", "models", "routes", "services", "utils", "frontend/src", "extensions/offer-widget/blocks"]
            .flatMap(files)];
    for (const file of sources.filter(file => /\.(?:[cm]?jsx?|tsx?|liquid|html)$/.test(file))) {
        const content = read(file);
        const approved = file === "utils/telemetry.js" ? 2 : file === "frontend/src/telemetry.js" ? 1 : 0;
        const source = file.endsWith(".liquid")
            ? [...content.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join("\n") : content;
        const tokens = tokenize(source, {
            ecmaVersion: "latest", sourceType: "module", ecmaFeatures: { jsx: true },
        });
        assert.equal(tokens.filter(token => token.value === "console").length, approved, file);
        assert.ok(!/process\.(stdout|stderr|emitWarning)|\b(?:req|res)\.log\b/.test(content), file);
        assert.ok(!/\.(?:json|send|end)\(\s*(?:err(?:or)?\b|\{[^;]*?\b(?:message|error)\s*:\s*err(?:or)?\b)/.test(content), file);
    }
});

test("the shipped artifact contains exactly the checked browser sink and no stale JS or maps", () => {
    const page = read("frontend/dist/index.html");
    const asset = page.match(/src="\/frontend\/(assets\/index-[\w-]+\.js)"/)[1];
    const js = read("frontend/dist/" + asset);
    assert.deepEqual(files("frontend/dist").filter(file => /\.(?:js|map)$/.test(file)), ["frontend/dist/" + asset]);
    assert.match(page, /shopify-api-key" content="[a-z0-9]{32}"/);
    assert.ok(js.includes("/api/onboarding/ensure"));
    assert.ok(js.includes("resourcePicker"));
    // The served pre-patch asset contains both sets of summary cards.
    assert.equal(js.split("Conversion Rate").length - 1, 2);
    for (const label of ["Total Conversions", "Total Revenue", "Average Order Value"]) {
        assert.ok(js.includes(label), "Missing existing analytics card");
    }
    assert.ok(!/HOST:|API KEY:|RAW API DATA:|FETCH DASHBOARD CALLED|APP CREATED|sourceMappingURL=/.test(js));
    assert.equal((js.match(/\bconsole\b/g) || []).length, 1);
    assert.ok(js.includes("console.info(JSON.stringify("));
    // Exercise the emitted function and its two closed sets, with no browser,
    // network, SDK or application bootstrap in the evaluation context.
    const start = js.lastIndexOf("const ", js.indexOf('new Set(["bridge.create"'));
    const end = js.indexOf("const ", js.indexOf("console.info("));
    assert.ok(start >= 0 && end > start);
    const code = js.slice(start, end);
    const name = code.match(/function ([\w$]+)\(/)[1];
    const f = browser();
    const record = vm.runInNewContext(code + "\n" + name, { console: f.sink, crypto: { randomUUID } });
    record("bridge.create", "ok", access);
    record("offers.read", "failed", fault());
    record(marker, "ok");
    record("settings.read", marker);
    assert.deepEqual(f.stages(), ["bridge.create/ok", "offers.read/failed"]);
});
