// Optional offline smoke. Requires a preinstalled Playwright and a local Chromium
// executable. Never uses an existing profile, remote service or real App Bridge.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "../frontend/dist");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const assets = new Map(Array.from(html.matchAll(/\/frontend\/assets\/(index-[\w-]+\.(js|css))/g),
    ([url, name, type]) => [url, {
        body: fs.readFileSync(path.join(root, "assets", name)),
        contentType: type === "js" ? "application/javascript" : "text/css",
    }]));
const origin = "https://fixture.invalid";
const marker = "syntheticSecret391";
const metrics = {
    totalOffers: 3, totalImpressions: 200, totalClicks: 32, totalConversions: 4, totalRevenue: 120,
    clickThroughRate: 16, conversionRate: 2, averageOrderValue: 30, topPerformingOffers: [],
};
const sdk = `window.shopify = {
    idToken: async () => "${marker}",
    resourcePicker: async ({type, multiple}) => {
        if (type !== "product" || !multiple) throw Error("unexpected picker");
        return [{id:"gid://shopify/Product/42", title:"Example product", images:[]}];
    }
};`;

async function check(browser) {
    const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const logs = [], errors = [], failures = [], requests = [];
    let mode = 200, drafts = 0, ready = false;
    page.on("console", item => logs.push(item.text()));
    page.on("pageerror", error => errors.push(error.name));
    await context.route("**/*", async route => {
        const request = route.request();
        const { pathname, origin: host } = new URL(request.url());
        if (request.url() === "https://cdn.shopify.com/shopifycloud/app-bridge.js")
            return route.fulfill({ body: sdk, contentType: "application/javascript" });
        if (host !== origin) return route.abort();
        if (request.resourceType() === "document")
            return route.fulfill({ body: html, contentType: "text/html" });
        if (assets.has(pathname)) return route.fulfill(assets.get(pathname));
        if (!pathname.startsWith("/api/")) return route.abort();
        if (request.headers().authorization !== "Bearer " + marker || request.url().includes(marker))
            failures.push("credential transport");
        requests.push(pathname);
        if (pathname === "/api/onboarding/ensure") {
            ready = mode === 200;
            return route.fulfill({ status: mode, json: { ready, error: marker, supportId: marker } });
        }
        if (!ready) failures.push("premature load");
        if (pathname === "/api/analytics/dashboard")
            return route.fulfill({ json: { success: true, data: metrics } });
        if (pathname === "/api/offers" && request.method() === "POST") {
            const data = request.postDataJSON();
            if (data.status !== "draft" || !JSON.stringify(data.products).includes("42"))
                failures.push("draft contents");
            drafts++;
            return route.fulfill({ status: 201, json: { success: true } });
        }
        if (pathname === "/api/settings") return route.fulfill({ json: { showBranding: false } });
        if (pathname === "/api/offers") return route.fulfill({ json: { success: true, data: [] } });
        failures.push("unexpected API route");
        return route.abort();
    });
    async function open(view) {
        ready = false;
        await page.goto(origin + view + "?host=local&id_token=" + marker);
    }
    const visible = text => page.getByText(text, { exact: true }).first().waitFor();
    const click = text => page.getByRole("button", { name: text, exact: true }).first().click();
    mode = 403;
    await open("/");
    await visible("Try again");
    assert.equal(requests.length, 1);
    assert.ok(!(await page.locator("body").innerText()).includes(marker));
    mode = 200;
    await Promise.all([
        page.waitForEvent("console", msg => msg.text().includes("dashboard.ready")),
        click("Try again"),
    ]);
    await visible("Active Offers");
    await visible("$120.00");
    await visible("2.00%");
    assert.deepEqual(requests, ["/api/onboarding/ensure","/api/onboarding/ensure","/api/analytics/dashboard"]);
    console.log("PASS blocked launch, user retry, readiness and dashboard values");
    await open("/frontend/analytics");
    for (const title of ["Total Offers", "Total Impressions", "Total Clicks", "Total Conversions",
        "Total Revenue", "Click-Through Rate", "Conversion Rate", "Average Order Value",
        "3", "200", "32", "4", "$120.00", "16.00%", "2.00%", "$30.00"]) await visible(title);
    console.log("PASS direct analytics navigation, all eight labels and formatted values");
    await open("/frontend/offers/new");
    await page.getByLabel("Offer Name").fill("Fixture draft");
    // Optional default start is rounded down to this minute and may be in the past.
    await page.getByLabel("Start Date & Time (optional)").fill("");
    await click("Next");
    await click("Select Products");
    await visible("Example product");
    await click("Next");
    await click("Save as Draft");
    await visible("Active Offers");
    assert.equal(drafts, 1);
    console.log("PASS product picker, single draft submission and return to dashboard");
    await Promise.all([page.waitForResponse(res => res.url().endsWith("/api/settings")), open("/settings")]);
    assert.ok(requests.includes("/api/settings"));
    await open("/offers");
    await visible("Create Offer");
    assert.ok(requests.includes("/api/offers"));
    await page.goto(origin + "/");
    await visible("Open Oban from Apps in Shopify Admin.");
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, []);
    assert.ok(logs.some(line => line.includes("dashboard.ready")));
    assert.ok(!logs.some(line => line.includes(marker)));
    console.log("PASS settings, offer list, external launch fallback and browser privacy");
    await context.close();
}

(async () => {
    assert.equal(process.env.NODE_ENV, "test");
    const browser = await chromium.launch({
        executablePath: process.env.OBAN_LOCAL_CHROMIUM, headless: true,
        args: ["--disable-background-networking", "--disable-component-update",
            "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=127.0.0.1:9"],
    });
    try { await check(browser); } finally { await browser.close(); }
})().catch(error => {
    console.error(error.name, error.message.split("\n").slice(0,3).join(" ").replaceAll(marker, "[redacted]").slice(0,300));
    process.exitCode = 1;
});
