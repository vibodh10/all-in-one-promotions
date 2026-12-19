import "./utils/testBoundary.js";
import "./utils/fatal.js";
import { record } from "./utils/telemetry.js";
import app from "./app.js";

app.listen(process.env.PORT || 3000, "0.0.0.0", () => {
    record("server.ready", "ok");
});

export default app;
