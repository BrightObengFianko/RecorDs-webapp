const ARKESEL_BALANCE_URL =
    process.env.ARKESEL_BALANCE_URL ||
    "https://sms.arkesel.com/api/v2/clients/balance-details";

const { getN8NConfigStatus } = require("../services/n8nService");
const {
    disconnectOfficeSmsConfig,
    getOfficeSmsBalance,
    getOfficeSmsConfig,
    getOfficeSmsSettings,
    setCaseReceivedSmsEnabled,
    testOfficeSmsConfig,
    upsertOfficeSmsConfig
} = require("../utils/officeIntegration");
const { recordActivity, ACTIVITY_TYPES } = require("../utils/authActivity");

function normalizeRole(role) {
    return String(role || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function isSystemSuperAdmin(user) {
    return normalizeRole(user?.role) === "system_super_admin";
}

function canManageOfficeSms(user) {
    return ["admin", "office_admin", "system_super_admin"].includes(normalizeRole(user?.role));
}

function canManageCaseReceivedSms(user) {
    return ["admin", "office_admin", "system_super_admin", "staff", "office_staff", "branch_staff"]
        .includes(normalizeRole(user?.role));
}

function resolveOfficeId(req) {
    const requested = Number.parseInt(String(req.query?.office_id || req.body?.office_id || ""), 10);
    if (isSystemSuperAdmin(req.user) && Number.isInteger(requested)) return requested;
    return Number.parseInt(String(req.user?.office_id || ""), 10);
}

function requireOfficeScope(req, res) {
    if (!canManageOfficeSms(req.user)) {
        res.status(403).json({ success: false, message: "Only an authorized office administrator can manage SMS settings." });
        return null;
    }
    const officeId = resolveOfficeId(req);
    if (!Number.isInteger(officeId)) {
        res.status(400).json({ success: false, message: "A valid office is required." });
        return null;
    }
    if (!isSystemSuperAdmin(req.user) && String(officeId) !== String(req.user.office_id)) {
        res.status(403).json({ success: false, message: "You can only manage SMS settings for your own office." });
        return null;
    }
    return officeId;
}

function requireCaseReceivedSmsScope(req, res) {
    if (!canManageCaseReceivedSms(req.user)) {
        res.status(403).json({ success: false, message: "You are not allowed to manage case recorded SMS for this office." });
        return null;
    }
    const officeId = resolveOfficeId(req);
    if (!Number.isInteger(officeId)) {
        res.status(400).json({ success: false, message: "A valid office is required." });
        return null;
    }
    if (!isSystemSuperAdmin(req.user) && String(officeId) !== String(req.user.office_id)) {
        res.status(403).json({ success: false, message: "You can only manage case recorded SMS for your own office." });
        return null;
    }
    return officeId;
}

async function getN8NStatus(req, res) {
    try {
        return res.json({
            success: true,
            ...await getN8NConfigStatus(req.user?.office_id)
        });
    } catch (error) {
        console.error("N8N STATUS ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to load this office's SMS configuration." });
    }
}

function readFirstValue(source, keys) {
    for (const key of keys) {
        if (source && source[key] !== undefined && source[key] !== null) {
            return source[key];
        }
    }

    return null;
}

async function getSmsBalance(req, res) {
    try {
        const officeId = Number.parseInt(String(req.user?.office_id || ""), 10);
        if (!Number.isInteger(officeId)) return res.status(400).json({ success: false, message: "No office is assigned to this account." });
        const config = await getOfficeSmsConfig(officeId);
        // Delivery may be routed through n8n, but the office can still have
        // its encrypted Arkesel credentials available for balance lookup.
        if (config.apiKey) {
            const result = await getOfficeSmsBalance(officeId);
            return res.json({ success: true, balance: result.balance, bundle: result.balance === null ? null : `${result.balance} SMS credits available`, buyUrl: process.env.ARKESEL_BUNDLE_URL || null });
        }
        if (config.source !== "legacy-environment" || !process.env.ARKESEL_API_KEY) {
            return res.status(503).json({ success: false, message: "Arkesel SMS is not configured for this office." });
        }
        const response = await fetch(ARKESEL_BALANCE_URL, { method: "GET", headers: { Accept: "application/json", "Content-Type": "application/json", "api-key": process.env.ARKESEL_API_KEY }, signal: AbortSignal.timeout(8000) });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) return res.status(502).json({ success: false, message: "Unable to load the Arkesel SMS balance." });
        const source = payload?.data && typeof payload.data === "object" ? { ...payload, ...payload.data } : payload;
        const smsBalance = readFirstValue(source, ["sms_balance", "balance", "credits", "credit"]);
        return res.json({ success: true, balance: smsBalance, bundle: smsBalance === null ? null : `${smsBalance} SMS credits available`, buyUrl: process.env.ARKESEL_BUNDLE_URL || null });
    } catch (error) {
        console.error("ARKESEL BALANCE ERROR:", error.message);

        return res.status(502).json({
            success: false,
            message: "Unable to connect to the Arkesel SMS service."
        });
    }
}

async function getOfficeSmsSettingsHandler(req, res) {
    const officeId = requireCaseReceivedSmsScope(req, res);
    if (!officeId) return;
    try {
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
        const configuration = await getOfficeSmsSettings(officeId);
        if (!isSystemSuperAdmin(req.user)) {
            return res.json({
                success: true,
                officeId,
                configuration: {
                    status: configuration.status,
                    last_tested_at: configuration.last_tested_at,
                    last_error_code: configuration.last_error_code,
                    last_error_message: configuration.last_error_message,
                    last_balance: configuration.last_balance,
                    updated_at: configuration.updated_at,
                    case_received_sms_enabled: configuration.case_received_sms_enabled
                }
            });
        }
        return res.json({ success: true, officeId, configuration });
    } catch (error) {
        console.error("GET OFFICE SMS SETTINGS ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to load SMS settings." });
    }
}

async function updateCaseReceivedSmsToggle(req, res) {
    const officeId = requireCaseReceivedSmsScope(req, res);
    if (!officeId) return;
    try {
        const enabled = req.body?.case_received_sms_enabled === true;
        await setCaseReceivedSmsEnabled(officeId, enabled);
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
        return res.json({
            success: true,
            officeId,
            case_received_sms_enabled: enabled,
            message: enabled ? "Case recorded SMS enabled." : "Case recorded SMS disabled."
        });
    } catch (error) {
        console.error("UPDATE CASE RECEIVED SMS TOGGLE ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to update the case recorded SMS setting." });
    }
}

async function saveOfficeSmsSettings(req, res) {
    const officeId = requireOfficeScope(req, res);
    if (!officeId) return;
    try {
        res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
        const apiKey = String(req.body?.api_key || "").trim();
        const senderId = String(req.body?.sender_id || "").trim();
        let savedConfiguration = await getOfficeSmsSettings(officeId);
        if (apiKey || senderId) {
            savedConfiguration = await upsertOfficeSmsConfig({ officeId, apiKey, senderId });
            if (savedConfiguration.api_key_configured && savedConfiguration.sender_id) {
                await testOfficeSmsConfig(officeId);
            }
        }
        if (req.body?.case_received_sms_enabled !== undefined) {
            await setCaseReceivedSmsEnabled(officeId, req.body.case_received_sms_enabled === true);
        }
        savedConfiguration = await getOfficeSmsSettings(officeId);
        await recordActivity({ request: req, userId: req.user?.id, name: req.user?.name, email: req.user?.email, role: req.user?.role, activityType: ACTIVITY_TYPES.SETTINGS_CHANGED, officeId, details: "Office Arkesel SMS configuration saved. API key value was not recorded." });
        return res.json({ success: true, configuration: savedConfiguration });
    } catch (error) {
        if (error.code === "SMS_ENCRYPTION_KEY_MISSING") return res.status(503).json({ success: false, message: "SMS encryption is not configured on the server." });
        return res.status(502).json({ success: false, status: "ERROR", code: error.code || "ARKESEL_ERROR", message: error.message || "Unable to verify SMS settings." });
    }
}

async function testOfficeSmsSettings(req, res) {
    const officeId = requireOfficeScope(req, res);
    if (!officeId) return;
    try {
        const result = await testOfficeSmsConfig(officeId);
        await recordActivity({ request: req, userId: req.user?.id, name: req.user?.name, email: req.user?.email, role: req.user?.role, activityType: ACTIVITY_TYPES.SETTINGS_CHANGED, officeId, details: "Office Arkesel SMS connection tested successfully." });
        return res.json(result);
    } catch (error) {
        return res.status(502).json({ success: false, status: "ERROR", code: error.code || "ARKESEL_ERROR", message: error.message || "Unable to test the Arkesel connection." });
    }
}

async function getOfficeSmsBalanceHandler(req, res) {
    const officeId = requireOfficeScope(req, res);
    if (!officeId) return;
    try {
        return res.json({ success: true, ...(await getOfficeSmsBalance(officeId)) });
    } catch (error) {
        return res.status(502).json({ success: false, message: error.message || "Unable to load the Arkesel balance." });
    }
}

async function disconnectOfficeSmsSettings(req, res) {
    const officeId = requireOfficeScope(req, res);
    if (!officeId) return;
    try {
        await disconnectOfficeSmsConfig(officeId);
        await recordActivity({ request: req, userId: req.user?.id, name: req.user?.name, email: req.user?.email, role: req.user?.role, activityType: ACTIVITY_TYPES.SETTINGS_CHANGED, officeId, details: "Office Arkesel SMS configuration disconnected." });
        return res.json({ success: true, message: "Office SMS account disconnected." });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Unable to disconnect the office SMS account." });
    }
}

module.exports = {
    getN8NStatus,
    getSmsBalance,
    getOfficeSmsSettingsHandler,
    saveOfficeSmsSettings,
    testOfficeSmsSettings,
    getOfficeSmsBalanceHandler,
    disconnectOfficeSmsSettings,
    updateCaseReceivedSmsToggle
};
