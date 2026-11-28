const pool = require("../config/database");
const { sendToN8N } = require("../services/n8nService");
const { getOfficeSmsConfig } = require("./officeIntegration");

const NOTIFICATION_TYPE = "CASE_RECEIVED";

function receivedMessage(name) {
    return `Dear ${name}, we have received your birth certificate application. Your application is currently being processed. You will be notified by SMS when your certificate is ready for collection. Thank you.`;
}

function normalizeResult(result) {
    const root = result && typeof result === "object" ? result : {};
    const sources = [];
    const visited = new Set();

    // n8n can return the provider result directly, under `body`/`result`, or
    // inside a one-item array. Walk only response containers so delivery
    // status is not missed when the workflow wraps the Arkesel response.
    function collect(value, depth = 0) {
        if (!value || depth > 4 || typeof value !== "object" || visited.has(value)) return;
        visited.add(value);
        if (Array.isArray(value)) {
            value.forEach(item => collect(item, depth + 1));
            return;
        }
        sources.push(value);
        ["data", "body", "result", "response", "payload"].forEach(key => {
            const child = value[key];
            if (typeof child === "string") {
                try {
                    collect(JSON.parse(child), depth + 1);
                } catch (error) {
                    // Plain text is handled by the parent response below.
                }
            } else {
                collect(child, depth + 1);
            }
        });
    }

    collect(root);
    const failed = sources.some(item =>
        item.success === false ||
        ["error", "failed", "failure", "invalid"].includes(String(item.status || "").trim().toLowerCase())
    );
    const sent = sources.some(item =>
        item.success === true ||
        item.sent === true ||
        item.sms_sent === true ||
        item.delivered === true ||
        ["sent", "delivered", "success", "ok", "completed", "complete"].includes(
            String(item.status || "").trim().toLowerCase()
        ) ||
        (typeof item.message === "string" && /sms?\s+(sent|delivered)|sent\s+successfully/i.test(item.message))
    );
    if (failed) {
        const failure = sources.find(item =>
            item.error || item.error_message || item.reason ||
            ["error", "failed", "failure", "invalid"].includes(String(item.status || "").trim().toLowerCase())
        );
        return {
            status: "FAILED",
            error: String(failure?.error || failure?.error_message || failure?.reason || failure?.message || "SMS delivery failed.").slice(0, 500)
        };
    }
    if (sent) return { status: "SENT", error: null };
    return { status: "PENDING", error: null };
}

async function sendCaseReceivedSms(record, { force = false } = {}) {
    const setting = await pool.query(
        `SELECT COALESCE(case_received_sms_enabled, TRUE) AS enabled
         FROM office_sms_configurations
         WHERE office_id = $1
         LIMIT 1`,
        [record.office_id]
    );
    if (setting.rows[0] && setting.rows[0].enabled === false) {
        return { status: "SKIPPED", reason: "DISABLED" };
    }

    const message = receivedMessage(record.name);
    const inserted = await pool.query(
        `
            INSERT INTO case_sms_notifications
                (record_id, office_id, notification_type, customer_name, phone_number, message, status)
            VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
            ON CONFLICT (record_id, notification_type) DO NOTHING
            RETURNING id
        `,
        [record.id, record.office_id, NOTIFICATION_TYPE, record.name, record.phone_number, message]
    );

    if (!inserted.rowCount && !force) return { status: "SKIPPED" };

    const current = await pool.query(
        `SELECT id, status
         FROM case_sms_notifications
         WHERE record_id = $1 AND notification_type = $2
         LIMIT 1`,
        [record.id, NOTIFICATION_TYPE]
    );
    const notification = current.rows[0];
    if (!notification || notification.status === "SENT") {
        return { status: "SKIPPED" };
    }

    await pool.query(
        `UPDATE case_sms_notifications
         SET status = 'PENDING', attempts = attempts + 1,
             last_attempt_at = CURRENT_TIMESTAMP, error_message = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [notification.id]
    );

    try {
        const officeConfig = await getOfficeSmsConfig(record.office_id);
        const dedicatedWebhook = officeConfig.caseReceivedWebhookUrl
            ? {
                webhookUrl: officeConfig.caseReceivedWebhookUrl,
                webhookSecret: officeConfig.caseReceivedWebhookSecret
            }
            : null;
        const result = await sendToN8N({
            notification_id: notification.id,
            recordId: record.id,
            case_id: record.id,
            customer_name: record.name,
            phone_number: record.phone_number,
            office_id: record.office_id,
            notification_type: NOTIFICATION_TYPE,
            message,
            name: record.name,
            phoneNumber: record.phone_number,
            status: record.status
        }, record.office_id, dedicatedWebhook);
        const delivery = normalizeResult(result);
        await pool.query(
            `UPDATE case_sms_notifications
             SET status = $2::varchar,
                 sent_at = CASE WHEN $2::varchar = 'SENT' THEN CURRENT_TIMESTAMP ELSE sent_at END,
                 error_message = $3::text, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [notification.id, delivery.status, delivery.error]
        );
        return delivery;
    } catch (error) {
        const messageText = String(error.message || "SMS delivery failed.").slice(0, 500);
        await pool.query(
            `UPDATE case_sms_notifications
             SET status = 'FAILED', error_message = $2::text, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [notification.id, messageText]
        );
        return { status: "FAILED", error: messageText };
    }
}

async function listCaseReceivedSms({ user, status, officeId, limit = 100, offset = 0 }) {
    const values = [];
    const conditions = [];
    if (String(user?.role || "").toLowerCase().replace(/[ -]/g, "_") !== "system_super_admin") {
        values.push(user?.office_id || null);
        conditions.push(`n.office_id = $${values.length}`);
    } else if (officeId) {
        values.push(officeId);
        conditions.push(`n.office_id = $${values.length}`);
    }
    if (["PENDING", "SENT", "FAILED"].includes(String(status || "").toUpperCase())) {
        values.push(String(status).toUpperCase());
        conditions.push(`n.status = $${values.length}`);
    }
    values.push(Math.min(Math.max(Number(limit) || 100, 1), 200));
    const limitPosition = values.length;
    values.push(Math.max(Number(offset) || 0, 0));
    const offsetPosition = values.length;
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await pool.query(
        `SELECT n.*, o.name AS office_name, r.registration_date
         FROM case_sms_notifications n
         JOIN offices o ON o.id = n.office_id
         JOIN records r ON r.id = n.record_id
         ${where}
         ORDER BY n.created_at DESC
         LIMIT $${limitPosition} OFFSET $${offsetPosition}`,
        values
    );
    return result.rows;
}

module.exports = { NOTIFICATION_TYPE, sendCaseReceivedSms, listCaseReceivedSms };
