// Only these application sources can run in a fixture. No fallback to Node's
// loader, environment, dotenv, native database, timers, HTTP clients or SDK.
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const root = new URL("../", import.meta.url);
export const read = file => readFileSync(new URL(file, root), "utf8");
const paths = /^(?:index\.js|app\.js|(?:middleware|routes|services|jobs|models|utils)\/\w+\.js|frontend\/src\/(?:(?:api|pages)\/)?\w+\.jsx?)$/;

export const marker = "canary9345";
export const shop = marker + ".myshopify.com";
export const email = marker + "@example.invalid";
export const access = "shpat_" + marker;
export const tokens = {
    access_token: access, refresh_token: "refresh_" + marker,
    expires_in: 3600, refresh_token_expires_in: 86400,
};
export const fault = () => Object.assign(new Error("Bearer " + marker), {
    code: "23505", detail: email, query: "INSERT " + marker, parameters: [access],
    cause: new Error(marker), config: { headers: { Cookie: marker } },
    response: { data: { error: marker, access_token: access } },
});
export const reject = async () => { throw fault(); };
export const clean = value => {
    const text = inspect(value, { depth: null, maxStringLength: null, maxArrayLength: null });
    assert.ok(!text.includes(marker), "Sensitive fixture reached a sink");
};

export function response(body, status = 200, upstream = marker) {
    return { ok: status < 400, status, headers: { get: () => upstream }, json: async () => body };
}

function router() {
    const handlers = new Map();
    const middleware = [];
    const app = {
        middleware,
        use: (...args) => middleware.push(args),
        listen: (port, host, callback) => callback(), // no socket
        route: (method, url) => {
            const chain = handlers.get(method + " " + url) || [...handlers].find(([key]) => {
                const keyPath = key.slice(method.length + 1);
                return key.startsWith(method + " ") && keyPath.split(",").some(p =>
                    p === url || (p === "/frontend/" && url === "/frontend"));
            })?.[1];
            assert.ok(chain, "Fixture route must be explicitly registered");
            return chain;
        },
    };
    for (const method of ["get", "post", "put", "patch", "delete"]) {
        app[method] = (url, ...chain) => handlers.set(method + " " + url, chain);
    }
    return app;
}

export function fixture({ guard = false, env = {}, browser = false, adapters = null } = {}) {
    const logs = [];
    const events = () => logs.map(args => {
        clean(args);
        assert.equal(args.length, 1);
        assert.equal(typeof args[0], "string");
        return JSON.parse(args[0]);
    });
    const capture = (...args) => logs.push(args);
    const sink = Object.fromEntries(["info", "error", "log", "debug", "warn", "trace"].map(k => [k, capture]));
    const sdk = {
        auth: {
            begin: async ({ rawResponse }) => rawResponse.redirect("https://example.invalid/?state=" + marker),
            callback: async () => ({ session: { shop, accessToken: "old_" + marker } }),
        },
        session: { decodeSessionToken: async () => ({ dest: "https://" + shop, iss: "https://" + shop + "/admin", aud: marker,
            exp: Math.floor(Date.now()/1000) + 60, nbf: 1, iat: Math.floor(Date.now()/1000) }) },
        clients: { Rest: class { post = async () => {}; } },
        rest: { RestClient: class { post = reject; delete = reject; } },
    };
    const cfg = {
        NODE_ENV: "test", SHOPIFY_API_KEY: marker, SHOPIFY_API_SECRET: marker,
        VITE_SHOPIFY_API_KEY: marker, SHOPIFY_SCOPES: "read_products", HOST: "example.invalid",
        APP_URL: "https://example.invalid", CRON_SECRET: marker, RESEND_API_KEY: marker, ...env,
    };
    const f = {
        logs, events, sink, sdk, cfg, sdkLoggers: [], dotenv: 0, pools: 0, mailClients: 0,
        pool: adapters?.pool || { query: reject },
        ensure: reject, refresh: reject, uninstall: reject, database: new Proxy({}, { get: (obj, k) => obj[k] ?? reject }),
        mail: reject, fetch: reject,
        stages: () => events().map(e => e.stage + "/" + e.outcome),
    };
    const express = Object.assign(router, {
        Router: router, json: () => {}, raw: () => {}, static: () => {}, urlencoded: () => {},
    });
    const modules = new Map(Object.entries({
        express: { default: express }, dotenv: { default: { config: () => f.dotenv++ } },
        pg: { Pool: class { constructor() { f.pools++; throw Error("Forbidden pool"); } } },
        resend: { Resend: class {
            constructor() { f.mailClients++; }
            emails = { send: data => f.mail(data) };
        } },
        "node-cron": { default: { schedule: (_, job) => { f.job = job; } } },
        "@shopify/shopify-api/adapters/node": {},
        "@shopify/shopify-api": {
            LATEST_API_VERSION: "fixture",
            shopifyApi: opts => { f.sdkLoggers.push(opts.logger); return sdk; },
        },
        "node:async_hooks": { AsyncLocalStorage },
        "node:crypto": { createHmac: crypto.createHmac, randomBytes: crypto.randomBytes, randomUUID: crypto.randomUUID },
        "node:module": { createRequire: () => file => {
            assert.equal(file, "../package.json");
            return { version: "1.0.0" };
        } },
        crypto: { default: crypto }, url: { fileURLToPath }, path: { default: path },
        "utils/database.js": { default: f.database },
    }));
    if (!guard) {
        modules.set("utils/db.js", { default: f.pool });
        modules.set("utils/testBoundary.js", {});
        if (adapters) {
            modules.set("express", { default: adapters.express });
            modules.set("@shopify/shopify-api", adapters.sdk);
        } else {
            modules.set("utils/tokenManager.js", {
                ensureOnboarded: opts => f.ensure(opts),
                refreshOfflineToken: (...args) => f.refresh(...args),
                uninstall: (...args) => f.uninstall(...args),
                getValidOfflineAccessToken: async shop => (await f.pool.query("SELECT", [shop])).rows[0].access_token,
            });
        }
    }
    const context = vm.createContext({
        URL, URLSearchParams, Buffer, performance, Headers, AbortSignal, console: sink,
        process: {
            env: cfg, once: (name, listener) => { f[name] = listener; },
            exit: code => { f.exit = code; },
        },
        fetch: (...args) => f.fetch(...args),
    });
    if (browser) {
        f.effects = [];
        f.states = [];
        f.api = { get: reject, post: reject, interceptors: { request: { use: cb => { f.intercept = cb; } } } };
        const location = { origin: "https://example.invalid", pathname: "/", search: "?host=" + marker + "&id_token=" + marker, href: "https://example.invalid/" + marker };
        Object.assign(context, {
            window: { location, shopify: { idToken: () => f.bridge() } }, document: { getElementById: () => ({}) },
            crypto: { randomUUID: crypto.randomUUID }, setTimeout: (fn, ms) => ms < 5000 && fn(), clearTimeout: () => {}, setInterval: () => 0,
        });
        modules.set("react", {
            default: { createElement: () => null }, useState: initial => [initial, v => f.states.push(v)],
            useEffect: cb => f.effects.push(cb),
        });
        modules.set("react-dom/client", { default: { createRoot: () => ({ render() {} }) } });
        modules.set("react-router-dom", { useNavigate: () => {}, useParams: () => ({ id: marker }) });
        modules.set("frontend/src/App.jsx", { default: {} });
        modules.set("axios", { default: { defaults: {}, create: () => f.api } });
        const components = "Page Layout Card DataTable Banner Button Text BlockStack InlineStack SkeletonDisplayText SkeletonBodyText Spinner FormLayout TextField Select Modal Badge ButtonGroup EmptyState Checkbox Divider";
        modules.set("@shopify/polaris", Object.fromEntries(components.split(" ").map(c => [c, {}])));
        f.bridge = async () => marker;
    }
    const cache = new Map();
    function resolve(file) {
        if (cache.has(file)) return cache.get(file);
        let mod;
        if (modules.has(file)) {
            const exports = modules.get(file);
            mod = new vm.SyntheticModule(Object.keys(exports), function () {
                for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
            }, { context, identifier: file });
        } else {
            assert.ok(paths.test(file), "Unmocked import denied");
            let source = read(file);
            if (file.endsWith(".jsx")) {
                const esbuild = createRequire(new URL("frontend/package.json", root))("esbuild");
                source = esbuild.transformSync(source, { loader: "jsx", format: "esm", logLevel: "silent" }).code;
            }
            mod = new vm.SourceTextModule(source, {
                context, identifier: file,
                initializeImportMeta(meta) {
                    meta.url = new URL(file, root).href;
                    meta.env = { VITE_SHOPIFY_API_KEY: marker };
                },
            });
        }
        cache.set(file, mod);
        return mod;
    }
    f.load = async file => {
        const mod = resolve(file);
        if (mod.status === "unlinked") await mod.link((name, parent) => resolve(name.startsWith(".")
            ? path.posix.join(path.posix.dirname(parent.identifier), name) : name));
        if (mod.status !== "evaluated") await mod.evaluate();
        return mod.namespace;
    };
    f.call = async (file, method, url, input = {}, options = {}) => {
        const app = (await f.load(file))[url === "/offers" ? "storefrontRouter" : "default"];
        const { requestContext } = await f.load("utils/telemetry.js");
        const req = {
            shop, accessToken: access, session: { shop }, params: { id: marker },
            query: { shop, host: marker, code: marker, state: marker, key: marker, charge_id: marker, productId: marker },
            headers: { authorization: "Bearer " + marker, cookie: marker },
            body: { email, eventName: "offer_view", shop, metadata: { jwt: marker }, plan: "growth" },
            ...input,
        };
        const res = {
            statusCode: 200, headers: {}, status(n) { this.statusCode = n; return this; },
            setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
            getHeader(k) { return this.headers[k.toLowerCase()]; },
            send(v) { this.body = v; return this; }, json(v) { return this.send(v); },
            redirect(v) { this.setHeader("location", v); return this.status(302); },
            sendFile(path) { this.path = path; },
            destroy() { this.destroyed = true; },
        };
        const handler = options.handler || app.route(method, url).at(-1);
        await requestContext(req, res, () => handler(req, res, () => { res.next = true; }));
        events();
        if (res.statusCode >= 400) clean([res.body, res.headers]);
        return res;
    };
    return f;
}
