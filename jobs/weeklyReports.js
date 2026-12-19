import { failure, record } from "../utils/telemetry.js";
import cron from "node-cron";
import { sendWeeklyReports } from "../services/weeklyReports.js";

cron.schedule("0 9 * * 1", async () => {
    record("report.run", "started");

    try {
        await sendWeeklyReports();
        record("report.run", "ok");
    } catch (err) {
        failure("report.run", err);
    }
}, {
    timezone: "UTC"
});
