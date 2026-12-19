// Install only in the server entry point, before loading application dependencies.
// Keep Node's fail-stop behaviour for uncaught exceptions (including its default
// unhandled rejection mode). Never forward the original reason or stack.
import { record } from "./telemetry.js";

process.once("uncaughtException", () => {
    try {
        record("server.fatal", "failed");
    } finally {
        process.exit(1);
    }
});
