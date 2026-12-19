import "./testBoundary.js";
import { failure, record } from "./telemetry.js";
import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_API_KEY);

export async function sendEmail(to, subject, html) {

    try {
        const result = await resend.emails.send({
            from: "onboarding@resend.dev",
            to,
            subject,
            html
        });
        record("email.delivery", result?.error ? "failed" : "ok");
    } catch (error) {
        failure("email.delivery", error);
        throw error;
    }
}
