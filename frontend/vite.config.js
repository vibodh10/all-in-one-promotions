import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ command }) => ({
    // Suppress unstructured diagnostics from bundled dependencies. Marking
    // calls pure lets the minifier retain argument side effects. Only our
    // allowlisted console.info sink is permitted by the artifact test.
    esbuild: command === "build" ? {
        pure: ["console.error", "console.warn", "console.log", "console.debug", "console.trace"],
    } : undefined,
    plugins: [react(), {
        name: "oban-public-app-id",
        transformIndexHtml: {
            order: "pre",
            handler(html) {
                const id = process.env.VITE_SHOPIFY_API_KEY;
                if (!/^[a-z0-9]{32}$/i.test(id || "")) throw new Error("Set the public Shopify app client ID");
                return html.replace(/\r\n/g, "\n").replace("%VITE_SHOPIFY_API_KEY%", id);
            },
        },
    }],
    base: '/frontend/',
    build: {
        commonjsOptions: {
            include: [/app-bridge/, /node_modules/],
        },
        outDir: 'dist',
    },
}));
