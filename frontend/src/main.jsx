import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App.jsx";
import { connectShop } from "./api/embedded.js";

const root = ReactDOM.createRoot(document.getElementById("root"));

async function launch() {
    root.render(<p role="status">Connecting to Shopify…</p>);
    const result = await connectShop();
    if (result.ready) {
        const path = window.location.pathname.replace(/^\/frontend(?=\/|$)/, "") || "/";
        root.render(<App initialPath={path} />);
        return;
    }
    root.render(
        <main style={{ font: "16px system-ui", margin: "2rem" }}>
            <h1>Connect Oban</h1>
            <p role="alert">{result.message}</p>
            {result.support && <p>Support ID {result.support}</p>}
            <button onClick={launch}>Try again</button>
        </main>
    );
}

void launch();
