const pool = require("../config/database");
const jwt = require("jsonwebtoken");
const { randomUUID } = require("crypto");
const { getJwtSecret } = require("../utils/authSecurity");

const DASHBOARD_REGISTRARS = [
    "ADMIN",
    "OFFICE",
    "NEW OFFICE",
    "NEW MARKET",
    "POLYCLINIC"
];
const { sendToN8N } = require("../services/n8nService");
const { formatPhoneNumber, isValidPhoneNumber } = require("../utils/phoneUtils");
const { boundedText, isIsoDate } = require("../utils/inputValidation");
const {
    ACTIVITY_TYPES,
    recordActivity,
    makeRecordSnapshot
} = require("../utils/authActivity");
const {
    normalizeRegistrar,
    normalizedRegistrarSql,
    normalizeRecordRows
} = require("../utils/registrarUtils");
const {
    NOTIFICATION_TYPES,
    NOTIFICATION_PRIORITIES,
    notifyAdmins,
    notifyAdminsGrouped,
    notifyRecordOwner,
    resolveRecordNotifications,
    refreshPendingApprovalNotifications
} = require("../utils/notifications");
const {
    sendCaseReceivedSms,
    listCaseReceivedSms
} = require("../utils/caseReceivedSms");
function normalizeRole(role) {
    return String(role || "")
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_")
        .replace(/_+/g, "_");
}

function isSystemSuperAdmin(user) {
    return normalizeRole(user?.role) === "system_super_admin";
}

function isBranchStaff(user) {
    return normalizeRole(user?.role) === "branch_staff";
}

function hasValidOfflineSyncCredential(credential, user) {
    try {
        const decoded = jwt.verify(String(credential || ""), getJwtSecret(), {
            algorithms: ["HS256"]
        });

        return decoded?.purpose === "offline_sync" &&
            String(decoded.id) === String(user?.id) &&
            String(decoded.office_id || "") === String(user?.office_id || "") &&
            Number(decoded.token_version || 0) === Number(user?.auth_token_version || 0);
    } catch (error) {
        return false;
    }
}

function canMutateRecords(user) {
    return ["admin", "office_admin", "system_super_admin", "staff"].includes(normalizeRole(user?.role));
}

function canCreateRecords(user) {
    return ["admin", "office_admin", "system_super_admin", "staff", "office_staff", "branch_staff"].includes(
        normalizeRole(user?.role)
    );
}

function addOfficeFilter(query, values, user, alias = "r") {
    if (isSystemSuperAdmin(user)) return query;
    values.push(user?.office_id || null);
    return `${query} AND ${alias}.office_id = $${values.length}`;
}

function normalizeSmsWorkflowResult(workflowResult) {
    const rawResponse = workflowResult && typeof workflowResult === "object"
        ? workflowResult
        : { message: String(workflowResult || "") };
    const nestedResponse = rawResponse.data && typeof rawResponse.data === "object"
        ? rawResponse.data
        : {};
    const sources = [rawResponse, nestedResponse];
    const status = String(
        sources.map(source => source.status).find(value => value !== undefined) || ""
    ).trim().toLowerCase();
    const error = String(
        sources.map(source => source.error || source.error_message || source.reason).find(Boolean) ||
        (status === "error" || status === "failed" || status === "failure" ? rawResponse.message : "") ||
        ""
    ).trim();
    const terminalSources = sources.filter(source => {
        const sourceStatus = String(source.status || "").trim().toLowerCase();
        return source.final === true ||
            source.terminal === true ||
            typeof source.success === "boolean" ||
            ["sent", "delivered", "success", "error", "failed", "failure", "invalid"].includes(sourceStatus);
    });
    const explicitFailure = terminalSources.some(source =>
            source.success === false ||
            source.sms_sent === false ||
            source.sent === false ||
            source.delivered === false ||
            ["error", "failed", "failure"].includes(String(source.status || "").trim().toLowerCase())
    );
    const explicitSuccess = terminalSources.some(source =>
        source.sms_sent === true ||
        source.sent === true ||
        source.delivered === true ||
        source.sms_sent_candidate === true ||
        ["sent", "delivered", "success"].includes(String(source.status || "").trim().toLowerCase())
    );
    const acceptedForProcessing = sources.some(source =>
        source.accepted === true ||
        ["sending", "processing", "queued", "accepted", "pending"].includes(
            String(source.status || "").trim().toLowerCase()
        )
    );

    if (explicitFailure) {
        return {
            success: false,
            status: "ERROR",
            message: null,
            error: error || "SMS workflow failed.",
            rawResponse
        };
    }

    if (acceptedForProcessing) {
        return {
            success: false,
            accepted: true,
            status: "SENDING",
            message: String(rawResponse.message || "SMS request accepted and is processing.").trim(),
            error: null,
            rawResponse
        };
    }

    if (explicitSuccess) {
        return {
            success: true,
            status: "SENT",
            message: String(rawResponse.message || "SMS sent successfully.").trim(),
            error: null,
            rawResponse
        };
    }

    return {
        success: false,
        accepted: true,
        status: "SENDING",
        message: null,
        error: null,
        rawResponse
    };
}

async function saveSmsWorkflowState(recordId, workflowResult, attemptBy) {
    const smsResult = normalizeSmsWorkflowResult(workflowResult);

    if (smsResult.status !== "SENDING") {
        await pool.query(
        `
            UPDATE records
            SET
                sms_sent = $1,
                sms_status = $2,
                sms_error = $3,
                sms_error_at = CASE WHEN $4 THEN CURRENT_TIMESTAMP ELSE NULL END,
                sms_last_response = $5::jsonb,
                sms_last_attempt_at = CURRENT_TIMESTAMP,
                sms_last_attempt_by = $6,
                sms_date = CASE WHEN $7 THEN CURRENT_TIMESTAMP ELSE sms_date END,
                updated_at = CURRENT_TIMESTAMP
                        WHERE id = $8
                            AND LOWER(COALESCE(sms_status, '')) = 'sending'
                            AND LOWER(COALESCE(sms_sent::text, '')) NOT IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
        `,
        [
            smsResult.status === "SENT" ? "true" : "false",
            smsResult.status,
            smsResult.error,
            smsResult.status === "ERROR",
            JSON.stringify(smsResult.rawResponse || {}),
            attemptBy || null,
            smsResult.status === "SENT",
            recordId
        ]
        );
    }

    const currentResult = await pool.query(
        `
            SELECT sms_sent, sms_status, sms_error, sms_error_at, sms_last_response,
                   sms_last_attempt_at, sms_date
            FROM records
            WHERE id = $1
            LIMIT 1
        `,
        [recordId]
    );
    const current = currentResult.rows[0] || {};
    const currentStatus = String(current.sms_status || "").trim().toLowerCase();
    const currentSmsSent = ["true", "t", "yes", "y", "1", "sent", "success"].includes(
        String(current.sms_sent || "").trim().toLowerCase()
    );
    const finalStatus = currentSmsSent || currentStatus === "sent"
        ? "SENT"
        : currentStatus === "error" || String(current.sms_error || "").trim()
            ? "ERROR"
            : "SENDING";

    if (finalStatus === "SENT" && (current.sms_error || currentStatus !== "sent")) {
        await pool.query(
            `
                UPDATE records
                SET sms_status = 'SENT',
                    sms_error = NULL,
                    sms_error_at = NULL,
                    sms_date = COALESCE(sms_date, CURRENT_TIMESTAMP)
                WHERE id = $1
                  AND LOWER(COALESCE(sms_sent::text, '')) IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
            `,
            [recordId]
        );
        current.sms_status = "SENT";
        current.sms_error = null;
        current.sms_error_at = null;
    }

    return {
        ...smsResult,
        success: finalStatus === "SENT",
        status: finalStatus,
        error: finalStatus === "ERROR" ? current.sms_error || smsResult.error : null,
        rawResponse: current.sms_last_response || smsResult.rawResponse,
        record: current
    };
}

function normalizeStatusValue(value) {
    const status = String(value || "")
        .trim()
        .toLowerCase()
        .replace(/[_-]+/g, " ");

    if (!status) {
        return "Pending";
    }

    return status
        .split(" ")
        .filter(Boolean)
        .map(
            word =>
                word.charAt(0).toUpperCase() +
                word.slice(1)
        )
        .join(" ");
}

const RECEIVED_NOTE_MARKER = "RECEIVED STATUS: RECEIVED";

function getReceiptDetails(notes) {
    const text = String(notes || "");
    const markerIndex = text.toUpperCase().lastIndexOf(RECEIVED_NOTE_MARKER);

    if (markerIndex < 0) {
        return null;
    }

    const entry = text.slice(markerIndex);
    const valueFor = label => {
        const match = entry.match(new RegExp(`^${label}:\\s*(.+)$`, "im"));
        return match ? match[1].trim() : "";
    };

    return {
        date: valueFor("Received Date"),
        time: valueFor("Received Time"),
        by: valueFor("Received By")
    };
}

function formatReceiptMessage(receipt) {
    if (!receipt) {
        return "This case has already been marked as received.";
    }

    return `This case has already been marked as received. Received Date: ${receipt.date || "-"}; Received Time: ${receipt.time || "-"}; Received By: ${receipt.by || "-"}.`;
}

function normalizeClientUuid(value) {
    const clientUuid = String(value || "").trim();

    if (!clientUuid) {
        return null;
    }

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    return uuidPattern.test(clientUuid)
        ? clientUuid
        : null;
}

function recordNotificationBranch(record, request) {
    return String(request.user?.branch || "").trim() ||
        (record?.branch_id ? `Branch #${record.branch_id}` : "the assigned branch");
}

async function notifyRecordAdmins(request, {
    type,
    title,
    message,
    priority = NOTIFICATION_PRIORITIES.INFO,
    recordId = null,
    branchId = null,
    eventId,
    notifyOwner = true,
    metadata = {}
}) {
    try {
        await notifyAdmins({
            type,
            title,
            message,
            priority,
            recordId,
            branchId,
            metadata: {
                ...metadata,
                event_id: eventId,
                actor_user_id: request.user?.id || null
            }
        });
        if (notifyOwner) {
            await notifyRecordOwner({
                type,
                title,
                message,
                priority,
                recordId,
                branchId,
                excludeUserId: request.user?.id,
                metadata: {
                    ...metadata,
                    event_id: eventId,
                    actor_user_id: request.user?.id || null
                }
            });
        }
    } catch (error) {
        // Notification delivery must not turn a successful record operation into a failure.
        console.error("RECORD ADMIN NOTIFICATION ERROR:", error.message);
    }
}

async function notifySmsAdmins(request, record, {
    success,
    errorMessage = null,
    smsStatus = null,
    eventId
}) {
    try {
        if (success) {
            await resolveRecordNotifications({
                type: NOTIFICATION_TYPES.SMS_FAILED,
                recordId: record.id
            });
        }

        const stableEventId = String(eventId || `sms:${record.id}:${record.updated_at || "unknown"}`);
        const actor = recordActorName(request);
        const phone = String(record.phone_number || "").trim() || "-";
        const status = smsStatus || (success ? "SENT" : "ERROR");
        await notifyAdminsGrouped({
            type: success ? NOTIFICATION_TYPES.SMS_ACTIVITY : NOTIFICATION_TYPES.SMS_FAILED,
            title: success
                ? `SMS Sent - ${record.name || `Case #${record.id}`}`
                : `SMS Error - ${record.name || `Case #${record.id}`}`,
            message: success
                ? `SMS sent successfully. Record ID: #${record.id}. Phone: ${phone}. Staff: ${actor}.`
                : `Record ID: #${record.id}. Phone: ${phone}. Error: ${errorMessage || "SMS workflow failed."}. Staff: ${actor}.`,
            priority: success
                ? NOTIFICATION_PRIORITIES.INFO
                : NOTIFICATION_PRIORITIES.IMPORTANT,
            groupingKey: `SMS:${success ? "SENT" : "ERROR"}:${record.id}`,
            groupingWindowMinutes: 10,
            eventId: stableEventId,
            recordId: record.id,
            branchId: record.branch_id,
            metadata: {
                event_ids: [stableEventId],
                record_ids: [record.id],
                sms_status: status,
                error: errorMessage || null,
                record_name: record.name || null,
                phone_number: phone,
                staff_name: actor,
                attempted_at: new Date().toISOString()
            },
            render: ({ count, metadata }) => ({
                title: success
                    ? `SMS Sent - ${metadata.record_name || `Case #${record.id}`}`
                    : `SMS Error - ${metadata.record_name || `Case #${record.id}`}`,
                message: success
                    ? `SMS sent successfully. Record ID: #${record.id}. Phone: ${metadata.phone_number || phone}. Staff: ${metadata.staff_name || actor}.`
                    : `Record ID: #${record.id}. Phone: ${metadata.phone_number || phone}. Error: ${metadata.error || errorMessage || "SMS workflow failed."}. Staff: ${metadata.staff_name || actor}.`,
                metadata
            })
        });
        await notifyRecordOwner({
            type: success ? NOTIFICATION_TYPES.SMS_ACTIVITY : NOTIFICATION_TYPES.SMS_FAILED,
            title: success
                ? `SMS Sent - ${record.name || `Case #${record.id}`}`
                : `SMS Error - ${record.name || `Case #${record.id}`}`,
            message: success
                ? `SMS sent successfully for Case #${record.id}.`
                : `SMS failed for Case #${record.id}: ${errorMessage || "SMS workflow failed."}.`,
            priority: success ? NOTIFICATION_PRIORITIES.INFO : NOTIFICATION_PRIORITIES.IMPORTANT,
            recordId: record.id,
            branchId: record.branch_id,
            metadata: {
                event_id: stableEventId,
                sms_status: status,
                error: errorMessage || null
            }
        });
    } catch (error) {
        console.error("SMS ADMIN NOTIFICATION ERROR:", error.message);
    }
}

function recordActorName(request) {
    return String(request.user?.name || "A staff member").trim();
}

function notificationWindowKey(minutes) {
    return Math.floor(Date.now() / (minutes * 60 * 1000));
}

/**
 * Normalizes a name for duplicate comparison
 * Removes extra spaces and converts to lowercase
 */
function normalizeName(name) {
    return String(name || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, " ");
}

function duplicateLockKey(category, name, dateOfBirth, dateOfDeath) {
    const isDeathCategory =
        String(category || "").toLowerCase().trim() === "death";
    const identifyingDate = isDeathCategory ? dateOfDeath : dateOfBirth;

    return [
        isDeathCategory ? "death" : "birth",
        normalizeName(name),
        String(identifyingDate || "").trim()
    ].join("|");
}

/**
 * Checks if a record is a duplicate
 * - Normal cases: same Category + normalized Name + Date of Birth
 * - Death cases: same Category + normalized Name + Date of Death
 */
async function checkDuplicateRecord(pool, category, name, dateOfBirth, dateOfDeath, officeId) {
    const isDeathCategory =
        category &&
        String(category).toLowerCase().trim() === "death";

    const normalizedName = normalizeName(name);

    const normalizedCategory = String(category || "").trim().toLowerCase();

    if (!normalizedCategory || !normalizedName) {
        return null;
    }

    let query;
    let params;

    if (isDeathCategory) {
        if (!dateOfDeath) return null;

        // Death cases use the date of death and the selected category.
        query = `
            SELECT id, name, category, date_of_death
            FROM records
            WHERE office_id = $4
              AND LOWER(TRIM(category)) = LOWER(TRIM($1))
              AND LOWER(TRIM(name)) = LOWER(TRIM($2))
              AND date_of_death = $3
            LIMIT 1
        `;
        params = [category, name, dateOfDeath, officeId];
    } else {
        if (!dateOfBirth) return null;

        // Other categories use the date of birth and the selected category.
        query = `
            SELECT id, name, category, date_of_birth
            FROM records
            WHERE office_id = $4
              AND LOWER(TRIM(category)) = LOWER(TRIM($1))
              AND LOWER(TRIM(name)) = LOWER(TRIM($2))
              AND date_of_birth = $3
            LIMIT 1
        `;
        params = [category, name, dateOfBirth, officeId];
    }

    const result = await pool.query(query, params);
    return result.rows[0] || null;
}

function recordSelectSql() {
    return `
        SELECT
            r.*,
            (SELECT n.sent_at AT TIME ZONE 'UTC'
             FROM case_sms_notifications n
             WHERE n.record_id = r.id
               AND n.notification_type = 'CASE_RECEIVED'
               AND n.status = 'SENT'
             ORDER BY n.sent_at DESC NULLS LAST
             LIMIT 1) AS case_received_sms_sent_at,
            COALESCE(b.name, '') AS branch_name
        FROM records r
        LEFT JOIN branches b
            ON b.id = r.branch_id
    `;
}

// Search results do not need the full SMS response/history payload. Keeping
// this projection small makes large result sets faster without changing the
// full record-details endpoint.
function recordSearchSelectSql() {
    return `
        SELECT
            r.id,
            r.category,
            r.name,
            r.date_of_birth,
            r.date_of_death,
            r.registration_date,
            r.phone_number,
            r.registrar,
            r.status,
            r.sms_sent,
            r.sms_date,
            r.sms_status,
            r.sms_error,
            r.notes,
            r.branch_id,
            r.office_id,
            r.created_by,
            r.created_at,
            r.updated_at,
            (SELECT n.sent_at AT TIME ZONE 'UTC'
             FROM case_sms_notifications n
             WHERE n.record_id = r.id
               AND n.notification_type = 'CASE_RECEIVED'
               AND n.status = 'SENT'
             ORDER BY n.sent_at DESC NULLS LAST
             LIMIT 1) AS case_received_sms_sent_at,
            COALESCE(b.name, '') AS branch_name
        FROM records r
        LEFT JOIN branches b
            ON b.id = r.branch_id
    `;
}

function dashboardBranchClause(user, officeContextId = null) {
    if (isSystemSuperAdmin(user) && Number.isInteger(officeContextId)) {
        return {
            clause: "WHERE r.office_id = $1",
            values: [officeContextId]
        };
    }

    if (isSystemSuperAdmin(user)) {
        return {
            clause: "",
            values: []
        };
    }

    return {
        clause: "WHERE r.office_id = $1",
        values: [user.office_id]
    };
}

async function resolveDashboardOfficeContext(req, queryKey = "office_id") {
    if (!isSystemSuperAdmin(req.user)) {
        return null;
    }

    const rawOfficeId = String(req.query?.[queryKey] || "").trim();
    if (!rawOfficeId) {
        return null;
    }

    const officeId = Number.parseInt(rawOfficeId, 10);
    if (!Number.isInteger(officeId) || officeId <= 0) {
        return false;
    }

    const result = await pool.query(
        `SELECT id, name, code, status FROM offices WHERE id = $1 LIMIT 1`,
        [officeId]
    );

    if (!result.rowCount) {
        return false;
    }

    req.dashboardOfficeContext = result.rows[0];
    return officeId;
}

const RECENT_RECORDS_PAGE_SIZE = 10;

function normalizeRecentRecordsLimit(value) {
    const limit = Number.parseInt(String(value || "10"), 10);
    return limit === 5 ? 5 : RECENT_RECORDS_PAGE_SIZE;
}

function normalizePage(value) {
    const page = Number.parseInt(String(value || "1"), 10);
    return Number.isInteger(page) && page > 0 ? page : 1;
}

function sqlDateText(value) {
    if (!value) {
        return null;
    }

    if (value instanceof Date) {
        return Number.isNaN(value.getTime())
            ? null
            : value.toISOString().slice(0, 10);
    }

    const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
}

async function queryRecentTodayRecords(user, requestedPage, officeContextId = null, requestedLimit = null) {
    const {
        clause,
        values
    } = dashboardBranchClause(user, officeContextId);

    // Branch Staff Recent Records are personal and limited to today's cases.
    // Keep the existing office scope for every other role unchanged.
    const recentValues = [...values];
    const recentClause = isBranchStaff(user)
        ? `${clause || "WHERE TRUE"} AND r.created_by = $${recentValues.length + 1}`
        : clause;
    if (isBranchStaff(user)) {
        recentValues.push(user?.id || null);
    }

    // registration_date is a PostgreSQL TIMESTAMP without time zone. The
    // application stores it as Ghana-local time, so compare against the
    // current Accra calendar day rather than the database server's timezone.
    const page = normalizePage(requestedPage);
    const pageSize = normalizeRecentRecordsLimit(requestedLimit);

    const todayResult = await pool.query(
        `
            SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date AS today
        `
    );

    const today = todayResult.rows[0]?.today;
    const selectedDateText = sqlDateText(today);
    const todayText = sqlDateText(today);
    const isToday = Boolean(selectedDateText && selectedDateText === todayText);

    if (!selectedDateText) {
        return {
            records: [],
            selectedDate: null,
            isToday: false,
            pagination: {
                page: 1,
                limit: pageSize,
                total: 0,
                totalPages: 0
            }
        };
    }

    const dateParameter = recentValues.length + 1;
    const limitParameter = recentValues.length + 2;
    const offsetParameter = recentValues.length + 3;
    const offset = (page - 1) * pageSize;
    // Branch Staff Recent Records means records actually created today by the
    // authenticated user. Prefer the Ghana-local registration date written at
    // creation time, with a UTC-to-Accra timestamp fallback for legacy rows.
    const selectedDateExpression = isBranchStaff(user)
        ? "COALESCE(r.registration_date::date, ((r.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Africa/Accra')::date)"
        : "COALESCE(r.registration_date, r.created_at)";
    const selectedDateCondition = isBranchStaff(user)
        ? `${selectedDateExpression} = $${dateParameter}::date`
        : `${selectedDateExpression} >= $${dateParameter}::date AND ${selectedDateExpression} < ($${dateParameter}::date + INTERVAL '1 day')`;
    const selectedDateClause = recentClause
        ? `${recentClause} AND ${selectedDateCondition}`
        : `WHERE ${selectedDateCondition}`;
    const dateValues = [
        ...recentValues,
        selectedDateText
    ];
    const statusClause = isBranchStaff(user)
        ? ` AND LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) IN (
                'processing',
                'waiting for approval'
            )`
        : ` AND LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) IN (
                'pending',
                'ready',
                'not ready'
            )`;
    const filteredDateClause = `${selectedDateClause}${statusClause}`;

    const [countResult, recordsResult] = await Promise.all([
        pool.query(
            `
                SELECT COUNT(*)::int AS total
                FROM records r
                ${filteredDateClause}
            `,
            dateValues
        ),
        pool.query(
            `
                ${recordSelectSql()}
                ${filteredDateClause}
                ORDER BY ${selectedDateExpression} DESC NULLS LAST, r.id DESC
                LIMIT $${limitParameter}
                OFFSET $${offsetParameter}
            `,
            [
                ...dateValues,
                pageSize,
                offset
            ]
        )
    ]);

    const total = Number(countResult.rows[0]?.total || 0);
    const totalPages = Math.ceil(total / pageSize);

    return {
        records: normalizeRecordRows(recordsResult.rows || []),
        selectedDate: selectedDateText,
        isToday,
        pagination: {
            page,
            limit: pageSize,
            total,
            totalPages
        }
    };
}

const getRecentTodayRecords = async (req, res) => {
    try {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        res.setHeader("Pragma", "no-cache");
        res.setHeader("Expires", "0");

        const officeContextId = await resolveDashboardOfficeContext(req);
        if (officeContextId === false) {
            return res.status(404).json({ success: false, message: "Office not found." });
        }
        const result = await queryRecentTodayRecords(
            req.user,
            req.query?.page,
            officeContextId,
            req.query?.limit
        );

        return res.json({
            success: true,
            records: result.records,
            selectedDate: result.selectedDate,
            isToday: result.isToday,
            pagination: result.pagination
        });
    } catch (error) {
        console.error("GET RECENT TODAY RECORDS ERROR:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to load today's records."
        });
    }
};

function assertBranchAccess(user, record) {
    // Branch Staff may only view records they personally created. Office
    // Admin, Staff, and System Super Admin keep their existing office scope.
    if (isBranchStaff(user)) {
        return String(record?.created_by || "") === String(user?.id || "");
    }
    return true;
}

// =========================================
// CREATE RECORD
// =========================================

const createRecord = async (req, res) => {
    let clientUuid = null;
    let transactionClient = null;

    try {
        if (!canCreateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to perform this action."
            });
        }

        const {
            category,
            name,
            date_of_birth,
            date_of_death,
            phone_number,
            registration_date,
            registrar,
            notes,
            client_uuid,
            offline_sync_credential
        } = req.body;

        if (
            boundedText(category, 100) === null ||
            boundedText(name, 150) === null ||
            boundedText(registrar, 150) === null ||
            boundedText(notes, 5000) === null
        ) {
            return res.status(400).json({
                success: false,
                message: "One or more record fields exceed the allowed length."
            });
        }

        const submittedDates = isBranchStaff(req.user)
            ? [date_of_birth, date_of_death]
            : [date_of_birth, date_of_death, registration_date];

        for (const dateValue of submittedDates) {
            if (dateValue && !isIsoDate(dateValue)) {
                return res.status(400).json({
                    success: false,
                    message: "Record dates must use YYYY-MM-DD format."
                });
            }
        }

        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message: "Customer name is required."
            });
        }

        if (!isValidPhoneNumber(phone_number)) {
            return res.status(400).json({
                success: false,
                message: "Phone number must be 9 digits without a leading 0 or 10 digits with a leading 0."
            });
        }

        if (
            category &&
            String(category).toLowerCase().trim() === "death" &&
            !date_of_death
        ) {
            return res.status(400).json({
                success: false,
                message: "Date of death is required for Death records."
            });
        }

        // Branch is retained only as legacy data. New records are scoped by
        // office and do not require or inherit a branch assignment.
        const branchId = null;

        const requestedRegistrar =
            isBranchStaff(req.user)
                ? req.user?.name
                : registrar ?? req.user?.name;

        const nextRegistrar =
            normalizeRegistrar(
                requestedRegistrar ||
                req.user?.name ||
                "Unknown"
            ) || "Unknown";

        if (nextRegistrar.length > 150) {
            return res.status(400).json({
                success: false,
                message: "Registrar name is too long."
            });
        }

        clientUuid = normalizeClientUuid(client_uuid);

        if (client_uuid && !clientUuid) {
            return res.status(400).json({
                success: false,
                message: "Invalid client UUID."
            });
        }

        if (clientUuid && !hasValidOfflineSyncCredential(offline_sync_credential, req.user)) {
            return res.status(401).json({
                success: false,
                code: "OFFLINE_AUTH_REQUIRED",
                message: "The original authenticated user must log in before this offline record can sync."
            });
        }

        transactionClient = await pool.connect();
        await transactionClient.query("BEGIN");

        // Serialize the existing duplicate check and insert for the same case.
        // This closes the race where two users submit identical cases together.
        await transactionClient.query(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            [duplicateLockKey(category, name, date_of_birth, date_of_death)]
        );

        if (clientUuid) {
            const existingRecordResult =
                await transactionClient.query(
                    `
                        SELECT *
                        FROM records
                        WHERE client_uuid = $1
                          AND office_id = $2
                        LIMIT 1
                    `,
                    [clientUuid, req.user.office_id]
                );

            if (existingRecordResult.rows[0]) {
                await transactionClient.query("COMMIT");
                transactionClient.release();
                transactionClient = null;
                return res.status(200).json({
                    success: true,
                    message: "Record already exists.",
                    record: existingRecordResult.rows[0]
                });
            }
        }

        // Format phone number to Ghana format (233...)
        const formattedPhone = formatPhoneNumber(phone_number);

        // =========================================
        // DUPLICATE CASE PROTECTION
        // =========================================

        const duplicateRecord = await checkDuplicateRecord(
            transactionClient,
            category,
            name,
            date_of_birth,
            date_of_death,
            req.user.office_id
        );

        if (duplicateRecord) {
            await transactionClient.query("ROLLBACK");
            transactionClient.release();
            transactionClient = null;
            return res.status(409).json({
                success: false,
                message: "Case Already Recorded.",
                existingRecordId: duplicateRecord.id,
                existingRecord: {
                    id: duplicateRecord.id,
                    name: duplicateRecord.name,
                    category: duplicateRecord.category,
                    dateOfBirth: duplicateRecord.date_of_birth,
                    dateOfDeath: duplicateRecord.date_of_death
                }
            });
        }

        const initialStatus =
            isBranchStaff(req.user)
                ? "Processing"
                : "Pending";

        const branchStaffRecord = isBranchStaff(req.user);
        const registrationDateSql = branchStaffRecord
            ? "(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date"
            : "COALESCE($7::date, (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date)";
        const statusParameter = branchStaffRecord ? "$7" : "$8";
        const notesParameter = branchStaffRecord ? "$8" : "$9";
        const branchParameter = branchStaffRecord ? "$9" : "$10";
        const createdByParameter = branchStaffRecord ? "$10" : "$11";
        const clientUuidParameter = branchStaffRecord ? "$11" : "$12";
        const officeParameter = branchStaffRecord ? "$12" : "$13";

        const result = await transactionClient.query(
            `
                INSERT INTO records
                (
                    category,
                    name,
                    date_of_birth,
                    date_of_death,
                    phone_number,
                    registrar,
                    registration_date,
                    status,
                    notes,
                    branch_id,
                    created_by,
                    client_uuid,
                    office_id
                )
                VALUES
                ($1,$2,$3,$4,$5,$6,${registrationDateSql},${statusParameter},${notesParameter},${branchParameter},${createdByParameter},${clientUuidParameter},${officeParameter})
                RETURNING *
            `,
            branchStaffRecord
                ? [
                category || null,
                name.trim(),
                date_of_birth || null,
                date_of_death || null,
                formattedPhone,
                nextRegistrar,
                initialStatus,
                notes || null,
                branchId,
                req.user.id,
                clientUuid,
                req.user.office_id
            ]
                : [
                category || null,
                name.trim(),
                date_of_birth || null,
                date_of_death || null,
                formattedPhone,
                nextRegistrar,
                registration_date || null,
                initialStatus,
                notes || null,
                branchId,
                req.user.id,
                clientUuid,
                req.user.office_id
            ]
        );

        await transactionClient.query("COMMIT");
        transactionClient.release();
        transactionClient = null;

        const createdRecord = result.rows[0];
        // The database commit above is the source of truth. Audit and
        // notification work must not turn a successful insert into a 500.
        try {
            await recordActivity({
                request: req,
                userId: req.user?.id,
                name: req.user?.name,
                email: req.user?.email,
                role: req.user?.role,
                activityType: ACTIVITY_TYPES.RECORD_CREATED,
                recordId: createdRecord.id,
                branchId,
                branchName: req.user?.branch,
                details: "Record created.",
                recordSnapshot: makeRecordSnapshot(createdRecord)
            });

            const createdBranch = recordNotificationBranch(createdRecord, req);
            await notifyAdminsGrouped({
                type: NOTIFICATION_TYPES.RECORD_CREATED,
                priority: NOTIFICATION_PRIORITIES.INFO,
                groupingKey: `ALL_BRANCHES:${notificationWindowKey(15)}`,
                eventId: `record-created:${createdRecord.id}`,
                recordId: createdRecord.id,
                branchId: createdRecord.branch_id,
                metadata: {
                    record_ids: [createdRecord.id],
                    branch_ids: [createdRecord.branch_id],
                    branch_names: [createdBranch]
                },
                render: ({ count, metadata }) => {
                    const branches = metadata.branch_names || [];
                    const branchText = branches.length <= 1
                        ? ` at ${branches[0] || createdBranch}`
                        : ` across ${branches.length} branches`;
                    return {
                        title: count === 1 ? "New Record Created" : `${count} New Records`,
                        message: count === 1
                            ? `Case #${createdRecord.id} was created by ${recordActorName(req)}${branchText}.`
                            : `${count} records were created${branchText}.`
                    };
                }
            });

            // A valid client UUID means this record arrived through the offline
            // queue. The server only emits this event after the insert succeeds.
            if (clientUuid) {
                await notifyAdminsGrouped({
                    type: NOTIFICATION_TYPES.SYNC_SUCCEEDED,
                    title: "Record Synchronized",
                    message: `Case #${createdRecord.id} synchronized successfully.`,
                    priority: NOTIFICATION_PRIORITIES.INFO,
                    groupingKey: `SYNC_SUCCEEDED:${notificationWindowKey(10)}`,
                    groupingWindowMinutes: 10,
                    eventId: `sync:create:${clientUuid}`,
                    recordId: createdRecord.id,
                    branchId: createdRecord.branch_id,
                    metadata: {
                        record_ids: [createdRecord.id],
                        sync_event_ids: [`sync:create:${clientUuid}`]
                    },
                    render: ({ count }) => ({
                        title: count === 1 ? "Record Synchronized" : `${count} Records Synchronized`,
                        message: count === 1
                            ? `Case #${createdRecord.id} synchronized successfully.`
                            : `${count} records synchronized in the last 10 minutes.`
                    })
                });
            }

            if (normalizeStatusValue(createdRecord.status) === "Processing") {
                await refreshPendingApprovalNotifications({ markNewAsUnread: true });
            }
        } catch (sideEffectError) {
            console.error("CREATE RECORD POST-SAVE SIDE EFFECT ERROR:", sideEffectError.message);
        }

        // Branch staff cases must be approved before the customer receives the
        // recorded/processing SMS. Other roles retain the existing immediate
        // post-create behavior.
        if (!isBranchStaff(req.user)) {
            void sendCaseReceivedSms(createdRecord).catch(error => {
                console.error("CASE RECEIVED SMS ERROR:", error.message);
            });
        }

        return res.status(201).json({
            success: true,
            message: "Record created successfully.",
            record: normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        if (transactionClient) {
            try {
                await transactionClient.query("ROLLBACK");
            } catch (rollbackError) {
                console.error("CREATE RECORD ROLLBACK ERROR:", rollbackError);
            }
            transactionClient.release();
        }

        if (error.code === "23505" && clientUuid) {
            const existingRecordResult = await pool.query(
                `
                    SELECT *
                    FROM records
                    WHERE client_uuid = $1
                      AND office_id = $2
                    LIMIT 1
                `,
                [clientUuid, req.user.office_id]
            );

            if (existingRecordResult.rows[0]) {
                return res.status(200).json({
                    success: true,
                    message: "Record already exists.",
                    record: existingRecordResult.rows[0]
                });
            }
        }

        console.error("CREATE RECORD ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to create record."
        });
    }
};

const getCaseReceivedSmsNotifications = async (req, res) => {
    try {
        const rows = await listCaseReceivedSms({
            user: req.user,
            status: req.query?.status,
            officeId: req.query?.office_id,
            limit: req.query?.limit,
            offset: req.query?.offset
        });
        return res.json({ success: true, notifications: rows });
    } catch (error) {
        console.error("LIST CASE RECEIVED SMS ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to load case received SMS notifications." });
    }
};

const retryCaseReceivedSms = async (req, res) => {
    try {
        const notificationId = Number.parseInt(String(req.params.id), 10);
        if (!Number.isInteger(notificationId)) {
            return res.status(400).json({ success: false, message: "Invalid notification ID." });
        }

        const values = [notificationId];
        const officeClause = isSystemSuperAdmin(req.user)
            ? ""
            : "AND n.office_id = $2";
        if (!isSystemSuperAdmin(req.user)) values.push(req.user?.office_id || null);
        const result = await pool.query(
            `SELECT n.id AS notification_id, n.status AS notification_status,
                    r.id, r.name, r.phone_number, r.office_id, r.status
             FROM case_sms_notifications n
             JOIN records r ON r.id = n.record_id
             WHERE n.id = $1 ${officeClause}
             LIMIT 1`,
            values
        );
        const row = result.rows[0];
        if (!row) return res.status(404).json({ success: false, message: "Case received notification not found." });
        if (row.notification_status === "SENT") {
            return res.status(409).json({ success: false, message: "The case received SMS has already been sent." });
        }

        const delivery = await sendCaseReceivedSms(row, { force: true });
        return res.json({ success: delivery.status !== "FAILED", notification: delivery });
    } catch (error) {
        console.error("RETRY CASE RECEIVED SMS ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to retry the case received SMS." });
    }
};

// =========================================
// GET ALL RECORDS
// =========================================

const getRecords = async (req, res) => {
    try {
        let query = recordSelectSql();
        const values = [];

        if (!isSystemSuperAdmin(req.user)) {
            query += ` WHERE r.office_id = $1`;
            values.push(req.user.office_id);
        }

        if (isBranchStaff(req.user)) {
            query += values.length ? " AND r.created_by = $2" : " WHERE r.created_by = $1";
            values.push(req.user.id);
        }

        query += `
            ORDER BY r.registration_date DESC NULLS LAST, r.id DESC
        `;

        const result = await pool.query(query, values);

        return res.json({
            success: true,
            records: normalizeRecordRows(result.rows)
        });
    } catch (error) {
        console.error("GET RECORDS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to load records."
        });
    }
};

// =========================================
// RECORDS WAITING FOR APPROVAL
// =========================================

const getProcessingRecords = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to view approval cases."
            });
        }

        const {
            name,
            dateOfBirth,
            registrar,
            office_id: requestedOfficeId
        } = req.query;

        for (const dateValue of [dateOfBirth]) {
            if (dateValue && !isIsoDate(dateValue)) {
                return res.status(400).json({
                    success: false,
                    message: "Search dates must use YYYY-MM-DD format."
                });
            }
        }

        let query = `
            ${recordSelectSql()}
            WHERE LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) = 'processing'
        `;

        const values = [];
        let parameter = 1;

        if (!isSystemSuperAdmin(req.user)) {
            query += ` AND r.office_id = $${parameter}`;
            values.push(req.user.office_id);
            parameter++;
        } else if (requestedOfficeId) {
            const officeId = Number.parseInt(String(requestedOfficeId), 10);
            if (!Number.isInteger(officeId) || officeId <= 0) {
                return res.status(400).json({ success: false, message: "Office filter is invalid." });
            }
            query += ` AND r.office_id = $${parameter}`;
            values.push(officeId);
            parameter++;
        }

        if (name) {
            query += ` AND r.name ILIKE $${parameter}`;
            values.push(`%${name}%`);
            parameter++;
        }

        if (dateOfBirth) {
            query += ` AND r.date_of_birth::date = $${parameter}::date`;
            values.push(dateOfBirth);
            parameter++;
        }

        if (registrar) {
            query += ` AND ${normalizedRegistrarSql("r")} ILIKE $${parameter}`;
            values.push(`%${normalizeRegistrar(registrar)}%`);
        }

        query += " ORDER BY r.registration_date DESC NULLS LAST, r.id DESC";

        const result = await pool.query(query, values);

        return res.json({
            success: true,
            records: normalizeRecordRows(result.rows),
            count: result.rows.length
        });
    } catch (error) {
        console.error("GET PROCESSING RECORDS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to load approval cases."
        });
    }
};

// =========================================
// DASHBOARD SUMMARY
// =========================================

const getDashboardSummary = async (req, res) => {
    try {
        const role = normalizeRole(req.user?.role);
        const branchStaff = isBranchStaff(req.user);
        const officeContextId = await resolveDashboardOfficeContext(req);
        if (officeContextId === false) {
            return res.status(404).json({ success: false, message: "Office not found." });
        }

        const requestedRecentOfficeContextId = isSystemSuperAdmin(req.user)
            ? await resolveDashboardOfficeContext(req, "recent_office_id")
            : officeContextId;
        if (requestedRecentOfficeContextId === false) {
            return res.status(404).json({ success: false, message: "Office not found." });
        }
        const recentOfficeContextId = requestedRecentOfficeContextId ?? officeContextId;

        const {
            clause,
            values
        } = dashboardBranchClause(req.user, officeContextId);

        const requestedPeriod =
            String(req.query?.period || "daily")
                .trim()
                .toLowerCase();

        const period = [
            "daily",
            "monthly",
            "yearly"
        ].includes(requestedPeriod)
            ? requestedPeriod
            : "daily";

        const requestedRange =
            String(req.query?.range || "30d")
                .trim()
                .toLowerCase();

        const rangeDays = {
            "7d": 7,
            "30d": 30,
            "90d": 90,
            "1y": 365
        }[requestedRange] || 30;

        const rangeKey = [
            "7d",
            "30d",
            "90d",
            "1y"
        ].includes(requestedRange)
            ? requestedRange
            : "30d";

        const rangeMonths =
            Math.max(1, Math.ceil(rangeDays / 30));

        const rangeYears =
            Math.max(1, Math.ceil(rangeDays / 365));

        const periodConfig = {
            daily: {
                start: `(CURRENT_DATE - INTERVAL '${rangeDays - 1} days')`,
                step: "INTERVAL '1 day'",
                trunc: "day",
                previous: `(CURRENT_DATE - INTERVAL '${rangeDays * 2 - 1} days')`
            },
            monthly: {
                start: `(date_trunc('month', CURRENT_DATE) - INTERVAL '${rangeMonths - 1} months')`,
                step: "INTERVAL '1 month'",
                trunc: "month",
                previous: `(date_trunc('month', CURRENT_DATE) - INTERVAL '${rangeMonths * 2 - 1} months')`
            },
            yearly: {
                start: `(date_trunc('year', CURRENT_DATE) - INTERVAL '${rangeYears - 1} years')`,
                step: "INTERVAL '1 year'",
                trunc: "year",
                previous: `(date_trunc('year', CURRENT_DATE) - INTERVAL '${rangeYears * 2 - 1} years')`
            }
        }[period];

        const summaryValues = [
            ...values
        ];

        let summaryClause = clause;
        let parameter = summaryValues.length + 1;
        let yearParameter = null;

        const addSummaryFilter = (sql, value) => {
            summaryClause += summaryClause
                ? ` AND ${sql}`
                : ` WHERE ${sql}`;

            summaryValues.push(value);
            parameter++;
        };

        const requestedRegistrar = normalizeRegistrar(req.query?.registrar);

        const requestedYear = branchStaff
            ? new Date().getFullYear()
            : Number.parseInt(
                String(req.query?.year || ""),
                10
            );

        if (requestedRegistrar) {
            addSummaryFilter(
                `${normalizedRegistrarSql("r")} = $${parameter}`,
                requestedRegistrar
            );
        }

        if (req.query?.category) {
            addSummaryFilter(
                `LOWER(BTRIM(COALESCE(r.category, ''))) = LOWER(BTRIM($${parameter}))`,
                req.query.category
            );
        }

        if (
            Number.isInteger(requestedYear) &&
            requestedYear >= 1900 &&
            requestedYear <= 2200
        ) {
            yearParameter = parameter;
            addSummaryFilter(
                `EXTRACT(YEAR FROM COALESCE(r.registration_date::date, r.created_at::date)) = $${parameter}`,
                requestedYear
            );
        }

        if (yearParameter && period !== "daily") {
            periodConfig.start = `make_date($${yearParameter}::int, 1, 1)`;
            periodConfig.end = `LEAST(CURRENT_DATE, make_date($${yearParameter}::int, 12, 31))`;
            periodConfig.previous = `(make_date($${yearParameter}::int, 1, 1) - INTERVAL '1 year')`;
        }

        let overviewSummaryClause = summaryClause;
        const overviewSummaryValues = [...summaryValues];
        const requestedOverviewOfficeId = String(req.query?.overview_office_id || "").trim();

        if (isSystemSuperAdmin(req.user) && requestedOverviewOfficeId) {
            const overviewOfficeId = Number.parseInt(requestedOverviewOfficeId, 10);
            if (!Number.isInteger(overviewOfficeId) || overviewOfficeId <= 0) {
                return res.status(400).json({ success: false, message: "Select a valid office for Cases Overview." });
            }

            const officeResult = await pool.query(
                "SELECT id FROM offices WHERE id = $1 LIMIT 1",
                [overviewOfficeId]
            );
            if (!officeResult.rowCount) {
                return res.status(404).json({ success: false, message: "Office not found." });
            }

            overviewSummaryClause += overviewSummaryClause
                ? ` AND r.office_id = $${overviewSummaryValues.length + 1}`
                : `WHERE r.office_id = $${overviewSummaryValues.length + 1}`;
            overviewSummaryValues.push(overviewOfficeId);
        }

        const categoryOptionsClause = clause
            ? `${clause} AND NULLIF(BTRIM(r.category), '') IS NOT NULL`
            : "WHERE NULLIF(BTRIM(r.category), '') IS NOT NULL";

        const overviewDateCondition = `COALESCE(
            r.registration_date::date,
            r.created_at::date
        ) >= ${periodConfig.start}::date`;

        const overviewDateClause = overviewSummaryClause
            ? `${overviewSummaryClause} AND ${overviewDateCondition}`
            : `WHERE ${overviewDateCondition}`;

        const registrarPerformanceDateCondition = period === "daily"
            ? `COALESCE(
                r.registration_date::date,
                r.created_at::date
            ) = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date`
            : overviewDateCondition;

        const registrarPerformanceClause = summaryClause
            ? `${summaryClause} AND ${registrarPerformanceDateCondition}`
            : `WHERE ${registrarPerformanceDateCondition}`;

        const registrarPerformanceValues = [...summaryValues];
        const requestedRegistrarOfficeId = String(req.query?.registrar_office_id || "").trim();
        let registrarOfficeClause = "";
        let registrarOfficeId = null;

        if (isSystemSuperAdmin(req.user) && requestedRegistrarOfficeId) {
            registrarOfficeId = Number.parseInt(requestedRegistrarOfficeId, 10);
            if (!Number.isInteger(registrarOfficeId) || registrarOfficeId <= 0) {
                return res.status(400).json({ success: false, message: "Select a valid office for Registrar Performance." });
            }

            const officeResult = await pool.query(
                "SELECT id FROM offices WHERE id = $1 LIMIT 1",
                [registrarOfficeId]
            );
            if (!officeResult.rowCount) {
                return res.status(404).json({ success: false, message: "Office not found." });
            }

            registrarOfficeClause = ` AND r.office_id = $${registrarPerformanceValues.length + 1}`;
            registrarPerformanceValues.push(registrarOfficeId);
        }

        const registrarStaffOfficeClause = isSystemSuperAdmin(req.user) && registrarOfficeId === null
            ? ""
            : `AND u.office_id = $${registrarPerformanceValues.length + 1}`;

        if (isSystemSuperAdmin(req.user)) {
            if (registrarOfficeId !== null) {
                registrarPerformanceValues.push(registrarOfficeId);
            }
        } else {
            registrarPerformanceValues.push(req.user.office_id);
        }

        const activeCreatorPerformanceClause =
            `${registrarPerformanceClause}${registrarOfficeClause}
             AND creator.id IS NOT NULL
             AND creator.is_active = TRUE
             AND LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) NOT IN (
                 'processing',
                 'waiting for approval'
             )`;

        const todayCasesDateCondition = `COALESCE(
            r.registration_date::date,
            r.created_at::date
        ) = (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')::date`;
        const todayCasesStatusCondition = `LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) NOT IN (
            'processing',
            'waiting for approval'
        )`;
        const overviewReportSummaryClause = overviewSummaryClause
            ? `${overviewSummaryClause} AND ${todayCasesStatusCondition}`
            : `WHERE ${todayCasesStatusCondition}`;
        const overviewReportOverviewDateClause = `${overviewReportSummaryClause} AND ${overviewDateCondition}`;
        const dashboardVisibleClause = clause
            ? `${clause} AND ${todayCasesStatusCondition}`
            : `WHERE ${todayCasesStatusCondition}`;
        const reportSummaryClause = summaryClause
            ? `${summaryClause} AND ${todayCasesStatusCondition}`
            : `WHERE ${todayCasesStatusCondition}`;
        const reportOverviewDateClause = `${reportSummaryClause} AND ${overviewDateCondition}`;
        const todayCasesClause = clause
            ? `${clause} AND ${todayCasesDateCondition} AND ${todayCasesStatusCondition}`
            : `WHERE ${todayCasesDateCondition} AND ${todayCasesStatusCondition}`;

        const dashboardStatsValues = [...values];
        let dashboardStatsClause = dashboardVisibleClause;
        if (isSystemSuperAdmin(req.user) && registrarOfficeId !== null) {
            dashboardStatsClause += ` AND r.office_id = $${dashboardStatsValues.length + 1}`;
            dashboardStatsValues.push(registrarOfficeId);
        }
        const dashboardTodayCasesValues = [...values];
        let dashboardTodayCasesClause = todayCasesClause;
        if (isSystemSuperAdmin(req.user) && registrarOfficeId !== null) {
            dashboardTodayCasesClause += ` AND r.office_id = $${dashboardTodayCasesValues.length + 1}`;
            dashboardTodayCasesValues.push(registrarOfficeId);
        }

        // Branch Staff dashboard metrics are personal current-year metrics.
        // Keep the office scope, use the Accra calendar year, and restrict
        // only this role's metrics to records created by the authenticated user.
        const branchStaffMetricClause = branchStaff
            ? `${clause} AND EXTRACT(YEAR FROM COALESCE(r.registration_date::date, r.created_at::date)) = EXTRACT(YEAR FROM (CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra')) AND r.created_by = $${values.length + 1}`
            : "WHERE FALSE";
        const branchStaffMetricValues = branchStaff
            ? [...values, req.user.id]
            : [];

        // Recent Records is independent of the dashboard aggregates. Start it
        // now so it can run concurrently with the summary queries below.
        const recentTodayPromise = queryRecentTodayRecords(
            req.user,
            req.query?.recentPage,
            recentOfficeContextId,
            req.query?.recentLimit
        );

        const normalizeStatusSql =
            "LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' '))";

        const [
            statsResult,
            dailyResult,
            categoryResult,
            branchResult,
            categoryOptionsResult,
            registrarPerformanceResult,
            todayCasesResult,
            statusSmsResult,
            yearOptionsResult,
            branchStaffMetricsResult,
            branchStaffMonthlyResult,
            recentToday
        ] = await Promise.all([
            pool.query(
                `
                    SELECT
                        COUNT(*)::int AS total_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'ready'
                        )::int AS ready_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'pending'
                        )::int AS pending_records,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.sms_sent::text, '')) IN (
                                'true',
                                't',
                                'yes',
                                'y',
                                '1'
                            )
                        )::int AS sms_sent_records,
                        COUNT(*) FILTER (
                            WHERE COALESCE(
                                r.registration_date::date,
                                r.created_at::date
                            ) >= date_trunc('month', CURRENT_DATE)::date
                        )::int AS new_cases,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'ready'
                        )::int AS active_cases,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'not ready'
                        )::int AS closed_cases
                    FROM records r
                    ${dashboardStatsClause}
                `,
                dashboardStatsValues
            ),

            pool.query(
                `
                    WITH period_series AS (
                        SELECT generate_series(
                            ${periodConfig.start}::date,
                            ${periodConfig.end || "CURRENT_DATE"},
                            ${periodConfig.step}
                        )::date AS period_start
                    ),
                    filtered AS (
                        SELECT date_trunc(
                            '${periodConfig.trunc}',
                            COALESCE(
                            r.registration_date::date,
                            r.created_at::date
                            )
                        )::date AS period_start
                        FROM records r
                        ${overviewReportSummaryClause}
                    )
                    SELECT
                        to_char(period_series.period_start, 'YYYY-MM-DD') AS day,
                        COUNT(filtered.period_start)::int AS count
                    FROM period_series
                    LEFT JOIN filtered
                        ON filtered.period_start = period_series.period_start
                    GROUP BY period_series.period_start
                    ORDER BY period_series.period_start ASC
                `,
                overviewSummaryValues
            ),

            pool.query(
                `
                    SELECT
                        COALESCE(
                            NULLIF(BTRIM(r.category), ''),
                            'Uncategorized'
                        ) AS label,
                        COUNT(*)::int AS count
                    FROM records r
                    ${overviewReportOverviewDateClause}
                    GROUP BY 1
                    ORDER BY count DESC, label ASC
                    LIMIT 6
                `,
                overviewSummaryValues
            ),

            pool.query(
                `
                    SELECT
                        COALESCE(
                            NULLIF(BTRIM(b.name), ''),
                            'Unknown'
                        ) AS label,
                        COUNT(*)::int AS count
                    FROM records r
                    LEFT JOIN branches b
                        ON b.id = r.branch_id
                    ${dashboardVisibleClause}
                    GROUP BY 1
                    ORDER BY count DESC, label ASC
                    LIMIT 5
                `,
                values
            ),

            pool.query(
                `
                    SELECT DISTINCT
                        BTRIM(r.category) AS label
                    FROM records r
                    ${categoryOptionsClause}
                    ORDER BY label ASC
                `,
                values
            ),

            pool.query(
                `
                    WITH record_performance AS (
                        SELECT
                            UPPER(${normalizedRegistrarSql("r")}) AS label,
                            COALESCE(
                                NULLIF(BTRIM(b.name), ''),
                                NULLIF(BTRIM(creator_branch.name), ''),
                                'Office-level'
                            ) AS branch_name,
                            COALESCE(NULLIF(BTRIM(o.name), ''), '') AS office_name,
                            COUNT(*)::int AS count
                        FROM records r
                        LEFT JOIN branches b
                            ON b.id = r.branch_id
                        LEFT JOIN users creator
                            ON creator.id = r.created_by
                        LEFT JOIN branches creator_branch
                            ON creator_branch.id = creator.branch_id
                        LEFT JOIN offices o
                            ON o.id = r.office_id
                        ${activeCreatorPerformanceClause}
                        GROUP BY 1, 2, 3
                    ),
                    staff_without_records AS (
                        SELECT
                            UPPER(BTRIM(u.name)) AS label,
                            COALESCE(NULLIF(BTRIM(b.name), ''), 'Office-level') AS branch_name,
                            COALESCE(NULLIF(BTRIM(o.name), ''), '') AS office_name,
                            0::int AS count
                        FROM users u
                        LEFT JOIN branches b
                            ON b.id = u.branch_id
                        LEFT JOIN offices o
                            ON o.id = u.office_id
                        WHERE LOWER(REPLACE(REPLACE(COALESCE(u.role, ''), '_', ' '), '-', ' '))
                            IN ('staff', 'branch staff')
                          AND u.is_active = TRUE
                          ${registrarStaffOfficeClause}
                    )
                    SELECT label, branch_name, office_name, count
                    FROM record_performance
                    UNION ALL
                    SELECT s.label, s.branch_name, s.office_name, s.count
                    FROM staff_without_records s
                    WHERE NOT EXISTS (
                        SELECT 1
                        FROM record_performance r
                        WHERE r.label = s.label
                          AND r.branch_name = s.branch_name
                          AND r.office_name = s.office_name
                    )
                    ORDER BY count DESC, label ASC, branch_name ASC
                `,
                registrarPerformanceValues
            ),

            pool.query(
                `
                    SELECT COUNT(*)::int AS total
                    FROM records r
                    ${dashboardTodayCasesClause}
                `,
                dashboardTodayCasesValues
            ),

            pool.query(
                `
                    SELECT
                        COUNT(*)::int AS total_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'ready'
                        )::int AS ready_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'not ready'
                        )::int AS not_ready_records,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.sms_sent::text, '')) IN (
                                'true', 't', 'yes', 'y', '1', 'sent', 'success'
                            )
                        )::int AS sms_sent_records,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.sms_sent::text, '')) IN (
                                'failed', 'failure', 'error'
                            )
                        )::int AS sms_failed_records
                    FROM records r
                    ${reportOverviewDateClause}
                `,
                summaryValues
            ),

            pool.query(
                `
                    SELECT DISTINCT
                        EXTRACT(
                            YEAR FROM COALESCE(
                                r.registration_date::date,
                                r.created_at::date
                            )
                        )::int AS year
                    FROM records r
                    ${clause}
                    ORDER BY year DESC
                `,
                values
            ),

            pool.query(
                `
                    SELECT
                        COUNT(*)::int AS total_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'ready'
                        )::int AS ready_records,
                        COUNT(*) FILTER (
                            WHERE ${normalizeStatusSql} = 'pending'
                        )::int AS pending_records,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.category, '')) LIKE '%birth%'
                        )::int AS birth_certificates,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.category, '')) LIKE '%death%'
                        )::int AS death_certificates,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.sms_sent::text, '')) IN (
                                'true', 't', 'yes', 'y', '1', 'sent', 'success'
                            )
                        )::int AS sms_sent,
                        COUNT(*) FILTER (
                            WHERE LOWER(COALESCE(r.sms_sent::text, '')) IN (
                                'failed', 'failure', 'error'
                            )
                        )::int AS sms_failed
                    FROM records r
                    ${branchStaffMetricClause}
                `,
                branchStaffMetricValues
            ),

            pool.query(
                `
                    SELECT
                        to_char(
                            date_trunc('month', r.registration_date),
                            'YYYY-MM'
                        ) AS month,
                        COUNT(*)::int AS count
                    FROM records r
                    ${branchStaffMetricClause}
                    GROUP BY date_trunc('month', r.registration_date)
                    ORDER BY date_trunc('month', r.registration_date) ASC
                `,
                branchStaffMetricValues
            ),

            recentTodayPromise
        ]);

        const stats =
            statsResult.rows[0] || {};

        const previousPeriodStart =
            periodConfig.previous;

        const currentPeriodStart =
            periodConfig.start;

        const growthResult = await pool.query(
            `
                SELECT
                    COUNT(*) FILTER (
                        WHERE filtered.record_date >= ${currentPeriodStart}::date
                    )::int AS current_count,
                    COUNT(*) FILTER (
                        WHERE filtered.record_date >= ${previousPeriodStart}::date
                          AND filtered.record_date < ${currentPeriodStart}::date
                    )::int AS previous_count
                FROM (
                    SELECT COALESCE(
                        r.registration_date::date,
                        r.created_at::date
                    ) AS record_date
                    FROM records r
                    ${overviewSummaryClause}
                ) AS filtered
            `,
            overviewSummaryValues
        );

        const currentCount =
            Number(growthResult.rows[0]?.current_count || 0);
        const previousCount =
            Number(growthResult.rows[0]?.previous_count || 0);
        const overviewGrowth = previousCount === 0
            ? (currentCount > 0 ? 100 : 0)
            : ((currentCount - previousCount) / previousCount) * 100;

        const statusSms =
            statusSmsResult.rows[0] || {};

        const smsSentCount =
            Number(statusSms.sms_sent_records || 0);
        const smsFailedCount =
            Number(statusSms.sms_failed_records || 0);
        const smsAttemptedCount =
            smsSentCount + smsFailedCount;

        const statusSmsSummary = {
            totalRecords:
                Number(statusSms.total_records || 0),
            readyRecords:
                Number(statusSms.ready_records || 0),
            notReadyRecords:
                Number(statusSms.not_ready_records || 0),
            smsSent:
                smsSentCount,
            smsNotSent:
                Math.max(
                    0,
                    Number(statusSms.total_records || 0) -
                    smsAttemptedCount
                ),
            smsFailed:
                smsFailedCount,
            smsSuccessRate:
                smsAttemptedCount
                    ? (smsSentCount / smsAttemptedCount) * 100
                : 0
        };

        const branchStaffDashboard = branchStaff
            ? {
                ...(
                    branchStaffMetricsResult.rows[0] || {}
                ),
                monthlyProgress:
                    branchStaffMonthlyResult.rows || []
            }
            : null;

        let systemOverview = null;

        if (isSystemSuperAdmin(req.user)) {
            const [
                officesResult,
                usersResult,
                branchesResult,
                awaitingApprovalResult
            ] = await Promise.all([
                pool.query(
                    `SELECT
                        COUNT(*)::int AS total,
                        COUNT(*) FILTER (WHERE UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE')::int AS active,
                        COUNT(*) FILTER (WHERE UPPER(COALESCE(status, 'ACTIVE')) <> 'ACTIVE')::int AS inactive
                     FROM offices${Number.isInteger(officeContextId) ? " WHERE id = $1" : ""}`,
                    Number.isInteger(officeContextId) ? [officeContextId] : []
                ),
                pool.query(
                    `SELECT COUNT(*)::int AS count FROM users${Number.isInteger(officeContextId) ? " WHERE office_id = $1" : ""}`,
                    Number.isInteger(officeContextId) ? [officeContextId] : []
                ),
                pool.query(
                    `SELECT COUNT(*)::int AS count FROM branches${Number.isInteger(officeContextId) ? " WHERE office_id = $1" : ""}`,
                    Number.isInteger(officeContextId) ? [officeContextId] : []
                ),
                pool.query(
                    `SELECT COUNT(*)::int AS count
                     FROM records
                     WHERE LOWER(REPLACE(REPLACE(COALESCE(status, ''), '_', ' '), '-', ' '))
                           IN ('processing', 'waiting for approval', 'pending')
                       ${Number.isInteger(officeContextId) ? "AND office_id = $1" : ""}`,
                    Number.isInteger(officeContextId) ? [officeContextId] : []
                )
            ]);

            systemOverview = {
                offices:
                    officesResult.rows[0]?.total || 0,
                activeOffices:
                    officesResult.rows[0]?.active || 0,
                inactiveOffices:
                    officesResult.rows[0]?.inactive || 0,
                users:
                    usersResult.rows[0]?.count || 0,
                branches:
                    branchesResult.rows[0]?.count || 0,
                awaitingApproval:
                    awaitingApprovalResult.rows[0]?.count || 0,
                recordsThisMonth:
                    stats.new_cases || 0,
                systemStatus: "Online"
            };
        }

        return res.json({
            success: true,
            summary: {
                totalRecords:
                    branchStaff
                        ? Number(branchStaffMetricsResult.rows[0]?.total_records || 0)
                        : (stats.total_records || 0),
                readyRecords:
                    stats.ready_records || 0,
                pendingRecords:
                    stats.pending_records || 0,
                smsSent:
                    stats.sms_sent_records || 0,
                newCases:
                    stats.new_cases || 0,
                activeCases:
                    stats.active_cases || 0,
                closedCases:
                    stats.closed_cases || 0,
                recentRecords:
                    recentToday.records,
                recentRecordsDate:
                    recentToday.selectedDate,
                recentRecordsIsToday:
                    recentToday.isToday,
                recentRecordsPagination:
                    recentToday.pagination,
                dailyRecords:
                    dailyResult.rows || [],
                categoryBreakdown:
                    categoryResult.rows || [],
                categoryOptions:
                    categoryOptionsResult.rows || [],
                registrarPerformance:
                    registrarPerformanceResult.rows || [],
                todayCases:
                    Number(todayCasesResult.rows[0]?.total || 0),
                statusSms:
                    statusSmsSummary,
                branchStaffDashboard,
                yearOptions:
                    yearOptionsResult.rows || [],
                branchBreakdown:
                    branchResult.rows || [],
                systemOverview,
                officeContext: req.dashboardOfficeContext || null,
                overviewPeriod: period,
                overviewRange: rangeKey,
                overviewYear: branchStaff
                    ? new Date().getFullYear()
                    : null,
                overviewGrowth
            }
        });
    } catch (error) {
        console.error(
            "DASHBOARD SUMMARY ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Unable to load dashboard summary."
        });
    }
};

// =========================================
// SEARCH RECORDS
// =========================================

const getRecordRegistrars = async (req, res) => {
    try {
        if (isSystemSuperAdmin(req.user)) {
            return res.json({ success: true, registrars: DASHBOARD_REGISTRARS });
        }

        if (!Number.isInteger(Number(req.user?.office_id))) {
            return res.json({ success: true, registrars: [] });
        }

        const result = await pool.query(
            `
                SELECT label
                FROM (
                    SELECT DISTINCT UPPER(${normalizedRegistrarSql("r")}) AS label
                    FROM records r
                    WHERE r.office_id = $1
                      AND NULLIF(BTRIM(${normalizedRegistrarSql("r")}), '') IS NOT NULL
                    UNION
                    SELECT DISTINCT UPPER(BTRIM(u.name)) AS label
                    FROM users u
                    WHERE u.office_id = $1
                      AND u.is_active = TRUE
                      AND LOWER(REPLACE(REPLACE(COALESCE(u.role, ''), '_', ' '), '-', ' '))
                          IN ('staff', 'branch staff')
                      AND NULLIF(BTRIM(u.name), '') IS NOT NULL
                ) scoped_registrars
                ORDER BY label ASC
            `,
            [Number(req.user.office_id)]
        );

        return res.json({
            success: true,
            registrars: result.rows.map(row => row.label).filter(Boolean)
        });
    } catch (error) {
        console.error("GET RECORD REGISTRARS ERROR:", error);
        return res.status(500).json({ success: false, message: "Unable to load registrars." });
    }
};

const getSmsStatus = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to view SMS errors."
            });
        }

        const result = await pool.query(
            `
                SELECT id, sms_status, sms_error, sms_error_at, sms_last_response,
                       sms_last_attempt_at, sms_last_attempt_by, sms_sent, sms_date
                FROM records
                WHERE NULLIF(BTRIM(COALESCE(sms_error, '')), '') IS NOT NULL
                                    AND LOWER(COALESCE(sms_status, '')) <> 'sent'
                                    AND LOWER(COALESCE(sms_sent::text, '')) NOT IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
                  AND ($1::int IS NULL OR office_id = $1)
                ORDER BY updated_at DESC NULLS LAST, id DESC
                LIMIT 1
            `,
            [isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        return res.json({
            success: true,
            error: result.rows[0] || null
        });
    } catch (error) {
        console.error("GET SMS STATUS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to load SMS status."
        });
    }
};

const searchRecords = async (req, res) => {
    try {
        const {
            name,
            phone,
            dateOfBirth,
            date_of_birth,
            status,
            category,
            registrar,
            fromDate,
            toDate,
            office_id: requestedOfficeId
        } = req.query;

        let query = `
            ${recordSearchSelectSql()}
            WHERE LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) <> 'processing'
        `;

        const values = [];
        let parameter = 1;

        if (isSystemSuperAdmin(req.user) && requestedOfficeId) {
            const officeId = Number.parseInt(String(requestedOfficeId), 10);
            if (!Number.isInteger(officeId) || officeId <= 0) {
                return res.status(400).json({
                    success: false,
                    message: "Select a valid office."
                });
            }

            const officeResult = await pool.query(
                "SELECT id FROM offices WHERE id = $1 LIMIT 1",
                [officeId]
            );
            if (!officeResult.rowCount) {
                return res.status(404).json({
                    success: false,
                    message: "Office not found."
                });
            }

            query += ` AND r.office_id = $${parameter}`;
            values.push(officeId);
            parameter++;
        } else if (!isSystemSuperAdmin(req.user)) {
            query += ` AND r.office_id = $${parameter}`;
            values.push(req.user.office_id);
            parameter++;
        }

        if (name) {
            query += `
                AND LOWER(COALESCE(r.name, '')) LIKE LOWER($${parameter})
            `;

            values.push(`%${name}%`);
            parameter++;
        }

        const dob =
            dateOfBirth ||
            date_of_birth;

        for (const textValue of [name, phone, category, registrar, status]) {
            if (textValue !== undefined && boundedText(textValue, 150) === null) {
                return res.status(400).json({
                    success: false,
                    message: "A search filter is too long."
                });
            }
        }

        const normalizedPhone = String(phone || "").replace(/\D/g, "");
        if (phone && !normalizedPhone) {
            return res.status(400).json({
                success: false,
                message: "Phone search must contain at least one digit."
            });
        }

        if (phone) {
            query += `
                AND regexp_replace(COALESCE(r.phone_number::text, ''), '[^0-9]', '', 'g')
                    LIKE '%' || regexp_replace($${parameter}, '[^0-9]', '', 'g') || '%'
            `;

            values.push(normalizedPhone);
            parameter++;
        }

        for (const dateValue of [dob, fromDate, toDate]) {
            if (dateValue && !isIsoDate(dateValue)) {
                return res.status(400).json({
                    success: false,
                    message: "Search dates must use YYYY-MM-DD format."
                });
            }
        }

        if (dob) {
            const normalizedCategory = String(category || "")
                .trim()
                .toLowerCase();
            const isDeathCategory = normalizedCategory.includes("death");
            const isBirthCategory = normalizedCategory.includes("birth");

            if (isDeathCategory && !isBirthCategory) {
                query += `
                    AND r.date_of_death::date = $${parameter}::date
                `;
            } else if (isBirthCategory && !isDeathCategory) {
                query += `
                    AND r.date_of_birth::date = $${parameter}::date
                `;
            } else {
                query += `
                    AND (
                        r.date_of_birth::date = $${parameter}::date
                        OR r.date_of_death::date = $${parameter}::date
                    )
                `;
            }

            values.push(dob);
            parameter++;
        }

        if (status) {
            query += `
                AND LOWER(REPLACE(r.status, '_', ' ')) =
                    LOWER(REPLACE($${parameter}, '_', ' '))
            `;

            values.push(status);
            parameter++;
        }

        if (category) {
            query += `
                AND LOWER(r.category) =
                    LOWER($${parameter})
            `;

            values.push(category);
            parameter++;
        }

        if (registrar) {
            query += `
                AND LOWER(${normalizedRegistrarSql("r")}) = LOWER($${parameter})
            `;

            values.push(normalizeRegistrar(registrar));
            parameter++;
        }

        if (
            fromDate &&
            toDate &&
            fromDate > toDate
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Registered From date cannot be later than Registered To date."
            });
        }

        if (
            fromDate &&
            toDate
        ) {
            query += `
                AND r.registration_date >= $${parameter}::date
                AND r.registration_date < ($${parameter + 1}::date + INTERVAL '1 day')
            `;

            values.push(
                fromDate,
                toDate
            );

            parameter += 2;
        } else if (fromDate) {
            query += `
                AND r.registration_date >= $${parameter}::date
            `;

            values.push(fromDate);
            parameter++;
        } else if (toDate) {
            query += `
                AND r.registration_date < ($${parameter}::date + INTERVAL '1 day')
            `;

            values.push(toDate);
            parameter++;
        }

        query += `
            ORDER BY r.registration_date DESC NULLS LAST, r.id DESC
        `;

        const result =
            await pool.query(
                query,
                values
            );

        return res.json({
            success: true,
            results:
                normalizeRecordRows(result.rows),
            count:
                result.rows.length
        });
    } catch (error) {
        console.error(
            "SEARCH RECORDS ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to search records."
        });
    }
};

const exportRecords = async (req, res) => {
    try {
        const {
            name, phone, dateOfBirth, status, category, registrar, fromDate, toDate,
            branch, office_id: requestedOfficeId
        } = req.query;
        const role = normalizeRole(req.user?.role);

        let branchId = null;
        // Branch filters are legacy-only. Office scope below is the access
        // boundary for every office role.

        for (const textValue of [name, phone, category, registrar, status]) {
            if (textValue !== undefined && boundedText(textValue, 150) === null) {
                return res.status(400).json({ success: false, message: "An export filter is too long." });
            }
        }
        const normalizedPhone = String(phone || "").replace(/\D/g, "");
        if (phone && !normalizedPhone) {
            return res.status(400).json({ success: false, message: "Phone search must contain at least one digit." });
        }
        for (const dateValue of [dateOfBirth, fromDate, toDate]) {
            if (dateValue && !isIsoDate(dateValue)) {
                return res.status(400).json({ success: false, message: "Export dates must use YYYY-MM-DD format." });
            }
        }
        if (fromDate && toDate && fromDate > toDate) {
            return res.status(400).json({ success: false, message: "Registered From date cannot be later than Registered To date." });
        }

        let query = `${recordSelectSql()} WHERE LOWER(REPLACE(REPLACE(COALESCE(r.status, ''), '_', ' '), '-', ' ')) <> 'processing'`;
        const values = [];
        let parameter = 1;
        const add = (clause, value) => {
            query += ` AND ${clause.replace(/\$(\d+)/g, () => `$${parameter}`)}`;
            values.push(value);
            parameter += 1;
        };

        if (isSystemSuperAdmin(req.user) && requestedOfficeId) {
            const officeId = Number.parseInt(String(requestedOfficeId), 10);
            if (!Number.isInteger(officeId) || officeId <= 0) {
                return res.status(400).json({ success: false, message: "Select a valid office." });
            }
            const officeResult = await pool.query("SELECT id FROM offices WHERE id = $1 LIMIT 1", [officeId]);
            if (!officeResult.rowCount) {
                return res.status(404).json({ success: false, message: "Office not found." });
            }
            add("r.office_id = $1", officeId);
        } else if (!isSystemSuperAdmin(req.user)) {
            add("r.office_id = $1", req.user.office_id);
        }
        if (isBranchStaff(req.user)) add("r.created_by = $1", req.user.id);
        if (name) add("r.name ILIKE $1", `%${name}%`);
        if (phone) {
            query += `
                AND regexp_replace(COALESCE(r.phone_number::text, ''), '[^0-9]', '', 'g')
                    LIKE '%' || regexp_replace($${parameter}, '[^0-9]', '', 'g') || '%'
            `;
            values.push(normalizedPhone);
            parameter += 1;
        }
        if (dateOfBirth) {
            const normalizedCategory = String(category || "").toLowerCase();
            if (normalizedCategory.includes("death") && !normalizedCategory.includes("birth")) {
                add("r.date_of_death::date = $1::date", dateOfBirth);
            } else if (normalizedCategory.includes("birth") && !normalizedCategory.includes("death")) {
                add("r.date_of_birth::date = $1::date", dateOfBirth);
            } else {
                query += ` AND (r.date_of_birth::date = $${parameter}::date OR r.date_of_death::date = $${parameter}::date)`;
                values.push(dateOfBirth);
                parameter += 1;
            }
        }
        if (status) add("LOWER(REPLACE(r.status, '_', ' ')) = LOWER(REPLACE($1, '_', ' '))", status);
        if (category) add("LOWER(r.category) = LOWER($1)", category);
        if (registrar) add(`LOWER(${normalizedRegistrarSql("r")}) = LOWER($1)`, normalizeRegistrar(registrar));
        if (fromDate) add("r.registration_date >= $1::date", fromDate);
        if (toDate) add("r.registration_date < ($1::date + INTERVAL '1 day')", toDate);
        query += " ORDER BY r.registration_date DESC NULLS LAST, r.id DESC";

        const result = await pool.query(query, values);
        const records = normalizeRecordRows(result.rows);
        const csvEscape = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
        const csvRows = [
            ["No", "Category", "Name", "Date of Birth/Death", "Phone", "Registration Date", "Registrar", "Status", "SMS Sent"],
            ...records.map((record, index) => [
                index + 1,
                record.category,
                record.name,
                String(record.category || "").toLowerCase().trim() === "death" ? record.date_of_death : record.date_of_birth,
                record.phone_number,
                record.registration_date,
                record.registrar,
                record.status,
                String(record.sms_sent).toLowerCase() === "true" ? "Yes" : "No"
            ])
        ].map(row => row.map(csvEscape).join(",")).join("\n");

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role,
            activityType: ACTIVITY_TYPES.DATA_EXPORT,
            branchId: branchId || null,
            branchName: req.user?.branch,
            details: `CSV export completed. ${records.length} records exported.`,
            newValue: JSON.stringify({
                branchId: branchId || "all",
                filters: { hasNameFilter: Boolean(name), hasPhoneFilter: Boolean(phone), hasDateFilter: Boolean(dateOfBirth), status, category, registrar, fromDate, toDate },
                count: records.length
            })
        });

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", "attachment; filename=RecorDs-cases.csv");
        return res.send(csvRows);
    } catch (error) {
        console.error("EXPORT RECORDS ERROR:", error);
        return res.status(500).json({ success: false, message: "Unable to export records." });
    }
};

// =========================================
// GET SINGLE RECORD
// =========================================

const getRecordById = async (req, res) => {
    try {
        const { id } = req.params;

        const result =
            await pool.query(
                `
                    ${recordSelectSql()}
                    WHERE r.id = $1
                      AND ($2::int IS NULL OR r.office_id = $2)
                      AND ($3::int IS NULL OR r.created_by = $3)
                    LIMIT 1
                `,
                [
                    id,
                    isSystemSuperAdmin(req.user) ? null : req.user.office_id,
                    isBranchStaff(req.user) ? req.user.id : null
                ]
            );

        const record =
            normalizeRecordRows(result.rows)[0];

        if (!record) {
            return res.status(404).json({
                success: false,
                message:
                    "Record not found."
            });
        }

        if (
            !assertBranchAccess(
                req.user,
                record
            )
        ) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to view this record."
            });
        }

        return res.json({
            success: true,
            record
        });
    } catch (error) {
        console.error(
            "GET RECORD ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to load record."
        });
    }
};

// =========================================
// UPDATE / EDIT RECORD
// =========================================

const updateRecord = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to perform this action."
            });
        }

        const { id } = req.params;

        const {
            category,
            name,
            date_of_birth,
            date_of_death,
            phone_number,
            registration_date,
            status,
            registrar,
            notes,
            expected_updated_at,
            client_uuid,
            offline_sync_credential
        } = req.body;

        if (
            boundedText(category, 100) === null ||
            boundedText(name, 150) === null ||
            boundedText(registrar, 150) === null ||
            boundedText(notes, 5000) === null
        ) {
            return res.status(400).json({
                success: false,
                message: "One or more record fields exceed the allowed length."
            });
        }

        for (const dateValue of [date_of_birth, date_of_death, registration_date]) {
            if (dateValue && !isIsoDate(dateValue)) {
                return res.status(400).json({
                    success: false,
                    message: "Record dates must use YYYY-MM-DD format."
                });
            }
        }

        const existingResult =
            await pool.query(
                `
                    SELECT *
                    FROM records
                    WHERE id = $1
                      AND ($2::int IS NULL OR office_id = $2)
                    LIMIT 1
                `,
                [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );

        const existingRecord =
            existingResult.rows[0];

        if (!name || !name.trim()) {
            return res.status(400).json({
                success: false,
                message:
                    "Customer name is required."
            });
        }

        if (!isValidPhoneNumber(phone_number)) {
            return res.status(400).json({
                success: false,
                message: "Phone number must be 9 digits without a leading 0 or 10 digits with a leading 0."
            });
        }

        if (
            category &&
            String(category)
                .toLowerCase()
                .trim() === "death" &&
            !date_of_death
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Date of death is required for Death records."
            });
        }

        if (!existingRecord) {
            return res.status(404).json({
                success: false,
                message:
                    "Record not found."
            });
        }

        if (client_uuid && !hasValidOfflineSyncCredential(offline_sync_credential, req.user)) {
            return res.status(401).json({
                success: false,
                code: "OFFLINE_AUTH_REQUIRED",
                message: "The original authenticated user must log in before this offline update can sync."
            });
        }

        if (
            expected_updated_at &&
            new Date(existingRecord.updated_at).getTime() !== new Date(expected_updated_at).getTime()
        ) {
            return res.status(409).json({
                success: false,
                message: "This record changed while the edit was offline. Review the latest record before retrying."
            });
        }

        const existingStatus = normalizeStatusValue(
            existingRecord.status ||
            "Pending"
        );

        const nextStatus =
            existingStatus === "Processing"
                ? "Processing"
                : status !== undefined &&
                    status !== null &&
                    String(status).trim() !== ""
                    ? normalizeStatusValue(status)
                    : existingStatus;

        const nextRegistrar = normalizeRegistrar(
            registrar !== undefined &&
            registrar !== null &&
            String(registrar).trim() !== ""
                ? registrar
                : existingRecord.registrar ||
                    req.user?.name ||
                    "Unknown"
        ) || "Unknown";

        // Format phone number to Ghana format (233...)
        const formattedPhone = formatPhoneNumber(phone_number);

        const result =
            await pool.query(
                `
                    UPDATE records
                    SET
                        category = $1,
                        name = $2,
                        date_of_birth = $3,
                        date_of_death = $4,
                        phone_number = $5,
                        -- Branch Staff cannot change registration dates. For Admin/Staff,
                        -- an omitted date keeps the existing value.
                        registration_date = ${isBranchStaff(req.user)
                            ? "registration_date"
                            : "COALESCE($6::date, registration_date)"},
                        status = $7,
                        registrar = $8,
                        notes = $9,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $10
                      AND ($11::int IS NULL OR office_id = $11)
                    RETURNING *
                `,
                [
                    category || null,
                    name.trim(),
                    date_of_birth || null,
                    date_of_death || null,
                    formattedPhone,
                    registration_date || null,
                    nextStatus,
                    nextRegistrar,
                    notes || null,
                    id,
                    isSystemSuperAdmin(req.user) ? null : req.user.office_id
                ]
            );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message:
                    "Record not found."
            });
        }

        const trackedFields = [
            ["name", "Name"],
            ["phone_number", "Phone number"],
            ["category", "Category"],
            ["date_of_birth", "Date of birth"],
            ["date_of_death", "Date of death"],
            ["registration_date", "Registration date"],
            ["registrar", "Registrar"],
            ["status", "Status"],
            ["notes", "Notes"]
        ];
        const changeSet = trackedFields
            .filter(([field]) => String(existingRecord[field] ?? "") !== String(result.rows[0][field] ?? ""))
            .map(([field, label]) => ({
                field,
                label,
                oldValue: existingRecord[field] ?? null,
                newValue: result.rows[0][field] ?? null
            }));

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role: req.user?.role,
            activityType: ACTIVITY_TYPES.RECORD_EDITED,
            recordId: result.rows[0].id,
            branchId: result.rows[0].branch_id,
            branchName: req.user?.branch,
            details: "Record edited.",
            recordSnapshot: makeRecordSnapshot(result.rows[0]),
            changeSet: changeSet.length ? changeSet : null
        });

        const updatedRecord = result.rows[0];
        await notifyAdminsGrouped({
            type: NOTIFICATION_TYPES.RECORD_UPDATED,
            priority: NOTIFICATION_PRIORITIES.INFO,
            groupingKey: `ALL_BRANCHES:${notificationWindowKey(15)}`,
            eventId: `record-updated:${updatedRecord.id}:${String(updatedRecord.updated_at || Date.now())}`,
            recordId: updatedRecord.id,
            branchId: updatedRecord.branch_id,
            metadata: {
                record_ids: [updatedRecord.id],
                branch_ids: [updatedRecord.branch_id],
                changed_fields: changeSet.map(change => change.field)
            },
            render: ({ count, metadata }) => {
                const recordIds = metadata.record_ids || [];
                if (recordIds.length === 1 && count > 1) {
                    return {
                        title: `Case #${recordIds[0]} Updated`,
                        message: `Case #${recordIds[0]} was updated multiple times.`
                    };
                }
                return {
                    title: count === 1 ? "Record Updated" : `${count} Records Updated`,
                    message: count === 1
                        ? `Case #${updatedRecord.id} was edited by ${recordActorName(req)}.`
                        : `${count} records were edited in the last 15 minutes.`
                };
            }
        });

        if (
            nextStatus === "Processing" &&
            normalizeStatusValue(existingRecord.status) !== "Processing"
        ) {
            await refreshPendingApprovalNotifications({ markNewAsUnread: true });
        }

        if (normalizeClientUuid(client_uuid)) {
            const syncEventId = `sync:update:${normalizeClientUuid(client_uuid)}`;
            await notifyAdminsGrouped({
                type: NOTIFICATION_TYPES.SYNC_SUCCEEDED,
                title: "Record Synchronized",
                message: `Case #${updatedRecord.id} synchronized successfully.`,
                priority: NOTIFICATION_PRIORITIES.INFO,
                groupingKey: `SYNC_SUCCEEDED:${notificationWindowKey(10)}`,
                groupingWindowMinutes: 10,
                eventId: syncEventId,
                recordId: updatedRecord.id,
                branchId: updatedRecord.branch_id,
                metadata: {
                    record_ids: [updatedRecord.id],
                    sync_event_ids: [syncEventId]
                },
                render: ({ count }) => ({
                    title: count === 1 ? "Record Synchronized" : `${count} Records Synchronized`,
                    message: `${count} record${count === 1 ? "" : "s"} synchronized in the last 10 minutes.`
                })
            });
        }

        // =========================================
        // TRIGGER n8n WHEN STATUS CHANGES TO READY
        // =========================================

        if (
            nextStatus === "Ready" &&
            normalizeStatusValue(
                existingRecord.status
            ) !== "Ready"
        ) {
            try {
                const workflowResult = await sendToN8N({
                    recordId:
                        result.rows[0].id,
                    category:
                        result.rows[0].category,
                    name:
                        result.rows[0].name,
                    dateOfBirth:
                        result.rows[0].date_of_birth,
                    dateOfDeath:
                        result.rows[0].date_of_death,
                    phoneNumber:
                        result.rows[0].phone_number,
                    registrar:
                        result.rows[0].registrar,
                    registrationDate:
                        result.rows[0].registration_date,
                    status:
                        result.rows[0].status,
                    notes:
                        result.rows[0].notes
                }, result.rows[0].office_id);

                await saveSmsWorkflowState(
                    result.rows[0].id,
                    workflowResult
                );

                console.log(
                    `n8n workflow triggered for updated record ${result.rows[0].id}`
                );
            } catch (n8nError) {
                await pool.query(
                    `
                        UPDATE records
                        SET sms_sent = 'false',
                            sms_status = 'Error',
                            sms_error = $1,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $2
                    `,
                    [n8nError.message, result.rows[0].id]
                );

                console.error(
                    "N8N WEBHOOK ERROR:",
                    n8nError.message
                );
            }
        }

        return res.json({
            success: true,
            message:
                "Record updated successfully.",
            record:
                normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        console.error(
            "UPDATE RECORD ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to update record."
        });
    }
};

// =========================================
// UPDATE SMS DETAILS / NOTE
// =========================================

const updateSmsDetails = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to perform this action."
            });
        }

        const { id } = req.params;
        const clearSms = req.body?.clearSms === true;
        const clearNote = req.body?.clearNote === true;

        if (!clearSms && !clearNote) {
            return res.status(400).json({
                success: false,
                message: "Select SMS details or note to clear."
            });
        }

        const result = await pool.query(
            `
                UPDATE records
                SET
                    sms_sent = CASE
                        WHEN $1 THEN 'false'
                        ELSE sms_sent
                    END,
                    sms_date = CASE
                        WHEN $1 THEN NULL
                        ELSE sms_date
                    END,
                    sms_status = CASE
                        WHEN $1 THEN 'NOT_SENT'
                        ELSE sms_status
                    END,
                    sms_error = CASE
                        WHEN $1 THEN NULL
                        ELSE sms_error
                    END,
                    sms_error_at = CASE
                        WHEN $1 THEN NULL
                        ELSE sms_error_at
                    END,
                    sms_last_response = CASE
                        WHEN $1 THEN NULL
                        ELSE sms_last_response
                    END,
                    notes = CASE
                        WHEN $2 THEN NULL
                        ELSE notes
                    END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $3
                  AND ($4::int IS NULL OR office_id = $4)
                RETURNING *
            `,
            [clearSms, clearNote, id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Record not found."
            });
        }

        if (clearSms) {
            await resolveRecordNotifications({
                type: NOTIFICATION_TYPES.SMS_FAILED,
                recordId: result.rows[0].id
            });
        }

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role: req.user?.role,
            activityType: ACTIVITY_TYPES.RECORD_EDITED,
            recordId: result.rows[0].id,
            branchId: result.rows[0].branch_id,
            branchName: req.user?.branch,
            details: "Record SMS details or note edited."
        });

        const editedRecord = result.rows[0];
        await notifyAdminsGrouped({
            type: NOTIFICATION_TYPES.RECORD_UPDATED,
            priority: NOTIFICATION_PRIORITIES.INFO,
            groupingKey: `ALL_BRANCHES:${notificationWindowKey(15)}`,
            eventId: `record-updated:${editedRecord.id}:${String(editedRecord.updated_at || Date.now())}`,
            recordId: editedRecord.id,
            branchId: editedRecord.branch_id,
            metadata: {
                record_ids: [editedRecord.id],
                branch_ids: [editedRecord.branch_id],
                changed_fields: [
                    ...(clearSms ? ["sms_sent", "sms_status", "sms_date", "sms_error"] : []),
                    ...(clearNote ? ["notes"] : [])
                ]
            },
            render: ({ count, metadata }) => {
                const recordIds = metadata.record_ids || [];
                return recordIds.length === 1 && count > 1
                    ? {
                        title: `Case #${recordIds[0]} Updated`,
                        message: `Case #${recordIds[0]} was updated multiple times.`
                    }
                    : {
                        title: count === 1 ? "Record Updated" : `${count} Records Updated`,
                        message: count === 1
                            ? `Case #${editedRecord.id} was edited by ${recordActorName(req)}.`
                            : `${count} records were edited in the last 15 minutes.`
                    };
            }
        });

        return res.json({
            success: true,
            message: clearSms && clearNote
                ? "SMS details and note cleared successfully."
                : clearSms
                    ? "SMS details cleared successfully."
                    : "Note cleared successfully.",
            record: normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        console.error("UPDATE SMS DETAILS ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to clear SMS details or note."
        });
    }
};

// =========================================
// MARK RECORD AS RECEIVED
// =========================================

const markRecordReceived = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to mark records as received."
            });
        }

        const { id } = req.params;
        const receiverName = String(req.user?.name || req.user?.email || "Unknown user").trim();
        const officeId = isSystemSuperAdmin(req.user) ? null : req.user?.office_id;

        // The READY check, duplicate check, office scope, and note append are
        // one atomic update so two simultaneous clicks cannot create entries.
        const updatedResult = await pool.query(
            `
                UPDATE records
                SET notes = CASE
                    WHEN NULLIF(BTRIM(COALESCE(notes, '')), '') IS NULL THEN
                        'RECEIVED STATUS: RECEIVED' || E'\\n' ||
                        'Received Date: ' || to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra', 'DD FMMonth YYYY') || E'\\n' ||
                        'Received Time: ' || to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra', 'FMHH12:MI AM') || E'\\n' ||
                        'Received By: ' || $1
                    ELSE
                        notes || E'\\n\\n' ||
                        'RECEIVED STATUS: RECEIVED' || E'\\n' ||
                        'Received Date: ' || to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra', 'DD FMMonth YYYY') || E'\\n' ||
                        'Received Time: ' || to_char(CURRENT_TIMESTAMP AT TIME ZONE 'Africa/Accra', 'FMHH12:MI AM') || E'\\n' ||
                        'Received By: ' || $1
                END,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $2
                  AND ($3::int IS NULL OR office_id = $3)
                  AND LOWER(REPLACE(REPLACE(COALESCE(status, ''), '_', ' '), '-', ' ')) = 'ready'
                  AND POSITION('${RECEIVED_NOTE_MARKER}' IN UPPER(COALESCE(notes, ''))) = 0
                RETURNING *
            `,
            [receiverName, id, officeId]
        );

        if (updatedResult.rows.length) {
            const record = normalizeRecordRows(updatedResult.rows)[0];
            const receipt = getReceiptDetails(record.notes);

            await recordActivity({
                request: req,
                userId: req.user?.id,
                name: req.user?.name,
                email: req.user?.email,
                role: req.user?.role,
                activityType: ACTIVITY_TYPES.RECORD_EDITED,
                recordId: record.id,
                branchId: record.branch_id,
                branchName: req.user?.branch,
                details: "Record marked as received."
            });

            return res.json({
                success: true,
                message: "Case marked as received successfully.",
                record,
                receipt
            });
        }

        const currentResult = await pool.query(
            `
                SELECT *
                FROM records
                WHERE id = $1
                  AND ($2::int IS NULL OR office_id = $2)
                LIMIT 1
            `,
            [id, officeId]
        );

        const currentRecord = currentResult.rows[0];
        if (!currentRecord) {
            return res.status(404).json({
                success: false,
                message: "Record not found."
            });
        }

        const receipt = getReceiptDetails(currentRecord.notes);
        if (receipt) {
            return res.status(409).json({
                success: false,
                message: formatReceiptMessage(receipt),
                receipt
            });
        }

        return res.status(409).json({
            success: false,
            message: "This case is not READY yet. You cannot mark it as received."
        });
    } catch (error) {
        console.error("MARK RECORD RECEIVED ERROR:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to mark this case as received."
        });
    }
};

// =========================================
// APPROVE / SET READY
// =========================================

const approveRecord = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to perform this action."
            });
        }

        const { id } = req.params;
        const { status } = req.body;

        const existingResult = await pool.query(
            "SELECT id, status FROM records WHERE id = $1 AND ($2::int IS NULL OR office_id = $2) LIMIT 1",
            [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        if (!existingResult.rows.length) {
            return res.status(404).json({
                success: false,
                message: "Record not found."
            });
        }

        if (
            normalizeStatusValue(existingResult.rows[0].status) ===
            "Processing"
        ) {
            return res.status(409).json({
                success: false,
                message: "Processing cases must be approved from the Account page."
            });
        }

        const newStatus =
            normalizeStatusValue(status);

        if (
            !["Ready", "Not Ready"].includes(
                newStatus
            )
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "Status must be Ready or Not Ready."
            });
        }

        const result =
            await pool.query(
                `
                    UPDATE records
                    SET
                        status = $1,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $2
                      AND ($3::int IS NULL OR office_id = $3)
                    RETURNING *
                `,
                [
                    newStatus,
                    id,
                    isSystemSuperAdmin(req.user) ? null : req.user.office_id
                ]
            );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message:
                    "Record not found."
            });
        }

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role: req.user?.role,
            activityType: ACTIVITY_TYPES.RECORD_APPROVED,
            recordId: result.rows[0].id,
            branchId: result.rows[0].branch_id,
            branchName: req.user?.branch,
            previousValue: existingResult.rows[0].status,
            newValue: result.rows[0].status,
            details: "Processing record approved."
        });

        const approvedRecord = result.rows[0];
        await notifyRecordAdmins(req, {
            type: NOTIFICATION_TYPES.RECORD_APPROVED,
            title: "Record Approved",
            message: `Case #${approvedRecord.id} was approved by ${recordActorName(req)}.`,
            recordId: approvedRecord.id,
            branchId: approvedRecord.branch_id,
            eventId: `record-approved:${approvedRecord.id}:${String(approvedRecord.updated_at || Date.now())}`,
            notifyOwner: newStatus !== "Ready",
            metadata: {
                record_id: approvedRecord.id,
                branch_id: approvedRecord.branch_id,
                previous_status: existingResult.rows[0].status,
                new_status: approvedRecord.status
            }
        });

        if (newStatus === "Ready") {
            try {
                await notifyRecordOwner({
                    recordId: approvedRecord.id,
                    excludeUserId: req.user?.id,
                    type: NOTIFICATION_TYPES.RECORD_READY,
                    title: "Case Ready for Collection",
                    message: `Case #${approvedRecord.id} is ready for collection.`,
                    priority: NOTIFICATION_PRIORITIES.IMPORTANT,
                    branchId: approvedRecord.branch_id,
                    metadata: {
                        record_id: approvedRecord.id,
                        branch_id: approvedRecord.branch_id,
                        previous_status: existingResult.rows[0].status,
                        new_status: approvedRecord.status,
                        event_id: `record-ready-owner:${approvedRecord.id}:${String(approvedRecord.updated_at || Date.now())}`
                    }
                });
            } catch (notificationError) {
                console.error("READY OWNER NOTIFICATION ERROR:", notificationError.message);
            }
        }

        // =========================================
        // TRIGGER n8n WHEN RECORD BECOMES READY
        // =========================================

        if (newStatus === "Ready") {
            try {
                const workflowResult = await sendToN8N({
                    recordId:
                        result.rows[0].id,
                    category:
                        result.rows[0].category,
                    name:
                        result.rows[0].name,
                    dateOfBirth:
                        result.rows[0].date_of_birth,
                    dateOfDeath:
                        result.rows[0].date_of_death,
                    phoneNumber:
                        result.rows[0].phone_number,
                    registrar:
                        result.rows[0].registrar,
                    registrationDate:
                        result.rows[0].registration_date,
                    status:
                        result.rows[0].status,
                    notes:
                        result.rows[0].notes
                }, result.rows[0].office_id);

                await saveSmsWorkflowState(
                    result.rows[0].id,
                    workflowResult
                );

                console.log(
                    `n8n workflow triggered for record ${result.rows[0].id}`
                );
            } catch (n8nError) {
                await pool.query(
                    `
                        UPDATE records
                        SET sms_sent = 'false',
                            sms_status = 'Error',
                            sms_error = $1,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $2
                    `,
                    [n8nError.message, result.rows[0].id]
                );

                console.error(
                    "N8N WEBHOOK ERROR:",
                    n8nError.message
                );
            }
        }

        return res.json({
            success: true,
            message:
                newStatus === "Ready"
                    ? "status is Ready"
                    : "status is not ready",
            record:
                normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        console.error(
            "APPROVE RECORD ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to update record status."
        });
    }
};

// =========================================
// APPROVE PROCESSING RECORD
// =========================================

const approveProcessingRecord = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to approve cases."
            });
        }

        const result = await pool.query(
            `
                UPDATE records
                SET
                    status = 'Pending',
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND ($2::int IS NULL OR office_id = $2)
                  AND LOWER(REPLACE(REPLACE(COALESCE(status, ''), '_', ' '), '-', ' ')) = 'processing'
                RETURNING *
            `,
            [req.params.id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        if (!result.rows.length) {
            const existing = await pool.query(
                "SELECT id, status FROM records WHERE id = $1 AND ($2::int IS NULL OR office_id = $2) LIMIT 1",
                [req.params.id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );

            if (!existing.rows.length) {
                return res.status(404).json({
                    success: false,
                    message: "Record not found."
                });
            }

            return res.status(409).json({
                success: false,
                message: "Only Processing cases can be approved."
            });
        }

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role: req.user?.role,
            activityType: ACTIVITY_TYPES.RECORD_APPROVED,
            recordId: result.rows[0].id,
            branchId: result.rows[0].branch_id,
            branchName: req.user?.branch,
            previousValue: "Processing",
            newValue: result.rows[0].status,
            details: "Processing record approved."
        });

        await refreshPendingApprovalNotifications();

        // Approval is the first point at which a branch-staff case is cleared
        // for the customer-facing recorded/processing SMS.
        void sendCaseReceivedSms(result.rows[0]).catch(error => {
            console.error("APPROVED CASE RECEIVED SMS ERROR:", error.message);
        });

        return res.json({
            success: true,
            message: "Case approved and moved to Pending.",
            record: normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        console.error("APPROVE PROCESSING RECORD ERROR:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to approve case."
        });
    }
};

// =========================================
// DELETE RECORD
// =========================================

const deleteRecord = async (req, res) => {
    try {
        if (!canMutateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to perform this action."
            });
        }

        const { id } = req.params;

        const result =
            await pool.query(
                `
                    DELETE FROM records
                    WHERE id = $1
                      AND ($2::int IS NULL OR office_id = $2)
                    RETURNING *
                `,
                [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                message:
                    "Record not found."
            });
        }

        await recordActivity({
            request: req,
            userId: req.user?.id,
            name: req.user?.name,
            email: req.user?.email,
            role: req.user?.role,
            activityType: ACTIVITY_TYPES.RECORD_DELETED,
            recordId: result.rows[0].id,
            branchId: result.rows[0].branch_id,
            branchName: req.user?.branch,
            details: "Record deleted. The deleted-case snapshot is preserved in this audit entry.",
            recordSnapshot: makeRecordSnapshot(result.rows[0])
        });

        const deletedRecord = result.rows[0];
        const deletedBranch = recordNotificationBranch(deletedRecord, req);
        await notifyRecordAdmins(req, {
            type: NOTIFICATION_TYPES.RECORD_DELETED,
            title: "Record Deleted",
            message: `Case #${deletedRecord.id} was deleted by ${recordActorName(req)}.`,
            priority: NOTIFICATION_PRIORITIES.IMPORTANT,
            branchId: deletedRecord.branch_id,
            eventId: `record-deleted:${deletedRecord.id}:${Date.now()}`,
            metadata: {
                record_id: deletedRecord.id,
                branch_id: deletedRecord.branch_id,
                branch_name: deletedBranch,
                recycle_bin: true
            }
        });

        // Keep the aggregated approval notification in sync after deleting a
        // case that may have been waiting for approval.
        await refreshPendingApprovalNotifications();

        return res.json({
            success: true,
            message:
                "Record deleted successfully.",
            record:
                normalizeRecordRows(result.rows)[0]
        });
    } catch (error) {
        console.error(
            "DELETE RECORD ERROR:",
            error
        );

        return res.status(500).json({
            success: false,
            message:
                "Unable to delete record."
        });
    }
};

// =========================================
// SEND SMS
// =========================================

const sendSms = async (req, res) => {
    try {
        if (!canCreateRecords(req.user)) {
            return res.status(403).json({
                success: false,
                message:
                    "You do not have permission to perform this action."
            });
        }

        const { id } = req.params;
        const message = String(req.body?.message || "").trim();

        if (!message) {
            return res.status(400).json({
                success: false,
                message: "Message is required."
            });
        }

        if (message.length > 160) {
            return res.status(400).json({
                success: false,
                message: "Message must not exceed 160 characters."
            });
        }

        const recordResult = await pool.query(
            `
                SELECT
                    id,
                    name,
                    category,
                    date_of_birth,
                    date_of_death,
                    phone_number,
                    registrar,
                    registration_date,
                    status,
                    notes,
                    branch_id,
                    sms_sent,
                    sms_status,
                    sms_error,
                    sms_error_at,
                    sms_last_response,
                    sms_last_attempt_at,
                    sms_last_attempt_by,
                    sms_date,
                    office_id
                FROM records
                WHERE id = $1
                  AND ($2::int IS NULL OR office_id = $2)
                LIMIT 1
            `,
            [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        const record = recordResult.rows[0];

        if (!record) {
            return res.status(404).json({
                success: false,
                message: "Record not found."
            });
        }

        if (!assertBranchAccess(req.user, record)) {
            return res.status(403).json({
                success: false,
                message: "You do not have permission to send SMS for this record."
            });
        }

        if (normalizeStatusValue(record.status) !== "Ready") {
            return res.status(400).json({
                success: false,
                message: "SMS can only be sent for Ready records."
            });
        }

        if (
            ["true", "t", "yes", "y", "1", "sent", "success"].includes(
                String(record.sms_sent || "").trim().toLowerCase()
            ) || String(record.sms_status || "").trim().toLowerCase() === "sent"
        ) {
            return res.status(409).json({
                success: false,
                message: "SMS has already been sent for this record."
            });
        }

        if (String(record.sms_status || "").trim().toLowerCase() === "sending") {
            return res.status(409).json({
                success: false,
                status: "SENDING",
                message: "An SMS is already being processed for this record."
            });
        }

        const phoneNumber = formatPhoneNumber(record.phone_number);

        if (!isValidPhoneNumber(phoneNumber)) {
            return res.status(400).json({
                success: false,
                message: "The record does not contain a valid phone number."
            });
        }

        const claimResult = await pool.query(
            `
                UPDATE records
                SET sms_sent = 'false',
                    sms_status = 'SENDING',
                    sms_error = NULL,
                    sms_error_at = NULL,
                    sms_last_response = NULL,
                    sms_last_attempt_at = CURRENT_TIMESTAMP,
                    sms_last_attempt_by = $2,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = $1
                  AND ($3::int IS NULL OR office_id = $3)
                  AND status = 'Ready'
                                    AND LOWER(COALESCE(sms_sent, 'false')) NOT IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
                                    AND LOWER(COALESCE(sms_status, '')) NOT IN ('sending', 'sent')
                RETURNING id, updated_at
            `,
            [id, req.user?.id || null, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );

        if (!claimResult.rowCount) {
            return res.status(409).json({
                success: false,
                message: "An SMS is already being processed for this record."
            });
        }

        try {
            const workflowResult = await sendToN8N({
                recordId: record.id,
                category: record.category,
                name: record.name,
                dateOfBirth: record.date_of_birth,
                dateOfDeath: record.date_of_death,
                phoneNumber,
                // Arkesel v2 requires recipients to be an array of phone strings.
                phone_number: phoneNumber,
                recipients: [phoneNumber],
                registrar: record.registrar,
                registrationDate: record.registration_date,
                status: record.status,
                notes: record.notes,
                message
            }, record.office_id);

            const smsResult = await saveSmsWorkflowState(
                record.id,
                workflowResult,
                req.user?.id
            );

            if (!smsResult.success) {
                if (smsResult.status === "SENDING") {
                    return res.status(202).json({
                        success: true,
                        accepted: true,
                        status: "SENDING",
                        message: "SMS request accepted. Delivery is still processing.",
                        record: {
                            id: record.id,
                            sms_sent: "false",
                            sms_status: "SENDING",
                            sms_error: null,
                            sms_date: record.sms_date
                        }
                    });
                }

                const smsError = smsResult.error;
                await recordActivity({
                    request: req,
                    userId: req.user?.id,
                    name: req.user?.name,
                    email: req.user?.email,
                    role: req.user?.role,
                    activityType: ACTIVITY_TYPES.SMS_ACTIVITY,
                    recordId: record.id,
                    branchId: record.branch_id,
                    branchName: req.user?.branch,
                    success: false,
                    details: `SMS status: ERROR. Name: ${record.name || "-"}. Phone: ${record.phone_number || phoneNumber}. ${smsError}`,
                    newValue: smsError,
                    recordSnapshot: makeRecordSnapshot({
                        ...record,
                        sms_status: "ERROR",
                        sms_error: smsError,
                        sms_last_response: smsResult.rawResponse
                    })
                });
                await notifySmsAdmins(req, record, {
                    success: false,
                    errorMessage: smsError,
                    smsStatus: "ERROR",
                    eventId: `sms:${record.id}:${claimResult.rows[0]?.updated_at || "unknown"}`
                });

                return res.status(502).json({
                    success: false,
                    status: "ERROR",
                    error: smsError,
                    message: smsError,
                    record: {
                        id: record.id,
                        sms_status: "ERROR",
                        sms_error: smsError
                    }
                });
            }

            const smsSent = smsResult.status === "SENT";

            await recordActivity({
                request: req,
                userId: req.user?.id,
                name: req.user?.name,
                email: req.user?.email,
                role: req.user?.role,
                activityType: ACTIVITY_TYPES.SMS_ACTIVITY,
                recordId: record.id,
                branchId: record.branch_id,
                branchName: req.user?.branch,
                success: smsSent,
                details: `SMS status: SENT. Name: ${record.name || "-"}. Phone: ${record.phone_number || phoneNumber}. SMS sent successfully.`
            });

            await notifySmsAdmins(req, record, {
                success: true,
                smsStatus: smsSent ? "Sent" : "Queued",
                eventId: `sms:${record.id}:${claimResult.rows[0]?.updated_at || "unknown"}`
            });

            const updatedResult = await pool.query(
                `
                    SELECT id, phone_number, sms_sent, sms_status, sms_error,
                           sms_error_at, sms_last_response, sms_last_attempt_at,
                           sms_last_attempt_by, sms_date
                    FROM records
                    WHERE id = $1
                      AND ($2::int IS NULL OR office_id = $2)
                `,
                [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );

            const updatedRecord = updatedResult.rows[0] || {};

            return res.json({
                success: true,
                status: "SENT",
                message: smsSent
                    ? "SMS sent successfully!"
                    : "SMS request queued for processing.",
                record: updatedRecord,
                details: {
                    phone_number: updatedRecord.phone_number || phoneNumber,
                    message,
                    record_id: id,
                    sent_at: updatedRecord.sms_date || new Date().toISOString()
                }
            });
        } catch (workflowError) {
            const workflowResponse = workflowError.smsResult?.rawResponse || workflowError.response || null;

            if (workflowError.outcomeUnknown) {
                await pool.query(
                    `
                        UPDATE records
                        SET sms_status = 'SENDING',
                            sms_error = NULL,
                            sms_error_at = NULL,
                            sms_last_response = $1::jsonb,
                            sms_last_attempt_at = CURRENT_TIMESTAMP,
                            updated_at = CURRENT_TIMESTAMP
                        WHERE id = $2
                          AND ($3::int IS NULL OR office_id = $3)
                                                    AND LOWER(COALESCE(sms_status, '')) = 'sending'
                                                    AND LOWER(COALESCE(sms_sent::text, '')) NOT IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
                    `,
                    [JSON.stringify(workflowResponse || {}), id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
                );

                const currentResult = await pool.query(
                    `
                        SELECT id, phone_number, sms_sent, sms_status, sms_error,
                               sms_error_at, sms_last_response, sms_last_attempt_at,
                               sms_last_attempt_by, sms_date
                        FROM records
                        WHERE id = $1
                          AND ($2::int IS NULL OR office_id = $2)
                    `,
                    [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
                );
                const currentRecord = currentResult.rows[0] || {};
                const currentStatus = String(currentRecord.sms_status || "").trim().toLowerCase();
                const currentSmsSent = ["true", "t", "yes", "y", "1", "sent", "success"].includes(
                    String(currentRecord.sms_sent || "").trim().toLowerCase()
                );

                if (currentSmsSent || currentStatus === "sent") {
                    return res.json({
                        success: true,
                        status: "SENT",
                        message: "SMS sent successfully.",
                        record: currentRecord
                    });
                }

                if (currentStatus === "error" || currentRecord.sms_error) {
                    return res.status(502).json({
                        success: false,
                        status: "ERROR",
                        error: currentRecord.sms_error || "SMS delivery failed.",
                        message: currentRecord.sms_error || "SMS delivery failed.",
                        record: currentRecord
                    });
                }

                return res.status(202).json({
                    success: true,
                    accepted: true,
                    status: "SENDING",
                    message: "The SMS request may still be processing. Its final database status will be checked.",
                    record: {
                        id: record.id,
                        sms_sent: "false",
                        sms_status: "SENDING",
                        sms_error: null,
                        sms_date: record.sms_date
                    }
                });
            }

            const smsError = String(workflowError.message || "SMS service rejected the request.").trim();
            await pool.query(
                `
                    UPDATE records
                    SET sms_sent = 'false',
                        sms_status = 'ERROR',
                        sms_error = $1,
                        sms_error_at = CURRENT_TIMESTAMP,
                        sms_last_response = $2::jsonb,
                        sms_last_attempt_at = CURRENT_TIMESTAMP,
                        sms_last_attempt_by = $3,
                        updated_at = CURRENT_TIMESTAMP
                    WHERE id = $4
                      AND ($5::int IS NULL OR office_id = $5)
                                            AND LOWER(COALESCE(sms_status, '')) = 'sending'
                                            AND LOWER(COALESCE(sms_sent::text, '')) NOT IN ('true', 't', 'yes', 'y', '1', 'sent', 'success')
                `,
                [smsError, JSON.stringify(workflowResponse || {}), req.user?.id || null, id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );

            const currentResult = await pool.query(
                `
                    SELECT id, phone_number, sms_sent, sms_status, sms_error,
                           sms_error_at, sms_last_response, sms_last_attempt_at,
                           sms_last_attempt_by, sms_date
                    FROM records
                    WHERE id = $1
                      AND ($2::int IS NULL OR office_id = $2)
                `,
                [id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
            );
            const currentRecord = currentResult.rows[0] || {};
            const currentStatus = String(currentRecord.sms_status || "").trim().toLowerCase();
            const currentSmsSent = ["true", "t", "yes", "y", "1", "sent", "success"].includes(
                String(currentRecord.sms_sent || "").trim().toLowerCase()
            );

            if (currentSmsSent || currentStatus === "sent") {
                return res.json({
                    success: true,
                    status: "SENT",
                    message: "SMS sent successfully.",
                    record: currentRecord
                });
            }

            if (currentStatus !== "error") {
                return res.status(202).json({
                    success: true,
                    accepted: true,
                    status: "SENDING",
                    message: "SMS is still processing; the final database status will be checked.",
                    record: currentRecord
                });
            }

            const confirmedError = currentRecord.sms_error || smsError;

            await recordActivity({
                request: req,
                userId: req.user?.id,
                name: req.user?.name,
                email: req.user?.email,
                role: req.user?.role,
                activityType: ACTIVITY_TYPES.SMS_ACTIVITY,
                recordId: record.id,
                branchId: record.branch_id,
                branchName: req.user?.branch,
                success: false,
                details: `SMS status: ERROR. Name: ${record.name || "-"}. Phone: ${record.phone_number || phoneNumber}. ${confirmedError}`,
                newValue: confirmedError,
                recordSnapshot: makeRecordSnapshot({
                    ...record,
                    sms_status: "ERROR",
                    sms_error: confirmedError,
                    sms_last_response: workflowResponse
                })
            });

            await notifySmsAdmins(req, record, {
                success: false,
                errorMessage: confirmedError,
                smsStatus: "Error",
                eventId: `sms:${record.id}:${claimResult.rows[0]?.updated_at || "unknown"}`
            });

            return res.status(502).json({
                success: false,
                status: "ERROR",
                error: confirmedError,
                message: confirmedError,
                record: currentRecord
            });
        }
    } catch (error) {
        console.error("SEND SMS ERROR:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to send SMS. Please try again."
        });
    }
};

const sendCustomSms = async (req, res) => {
    try {
        if (!canCreateRecords(req.user)) {
            return res.status(403).json({ success: false, message: "You do not have permission to send custom SMS." });
        }

        const messageInput = String(req.body?.message || "").trim();
        if (!messageInput) return res.status(400).json({ success: false, message: "Message is required." });
        if (messageInput.length > 160) return res.status(400).json({ success: false, message: "Message must not exceed 160 characters." });

        const recordResult = await pool.query(
            `SELECT id, name, category, date_of_birth, date_of_death, phone_number,
                    registrar, registration_date, status, notes, branch_id, office_id
             FROM records
             WHERE id = $1 AND ($2::int IS NULL OR office_id = $2)
             LIMIT 1`,
            [req.params.id, isSystemSuperAdmin(req.user) ? null : req.user.office_id]
        );
        const record = recordResult.rows[0];
        if (!record) return res.status(404).json({ success: false, message: "Record not found." });
        if (!assertBranchAccess(req.user, record)) return res.status(403).json({ success: false, message: "You do not have permission to send SMS for this record." });

        const phoneNumber = formatPhoneNumber(record.phone_number);
        if (!isValidPhoneNumber(phoneNumber)) return res.status(400).json({ success: false, message: "The record does not contain a valid phone number." });

        const resolvedMessage = messageInput
            .replace(/\{\{\s*name\s*\}\}/gi, String(record.name || "customer"))
            .replace(/\{\{\s*phone\s*\}\}/gi, phoneNumber)
            .replace(/\{\{\s*category\s*\}\}/gi, String(record.category || ""));
        const idempotencyKey = String(req.get("Idempotency-Key") || req.body?.idempotency_key || randomUUID()).slice(0, 120);

        const existing = await pool.query(
            `SELECT id, record_id, client_name, phone_number, message, status, error_message, sent_at, created_at
             FROM custom_sms_messages WHERE idempotency_key = $1 LIMIT 1`,
            [idempotencyKey]
        );
        if (existing.rows[0]) return res.status(200).json({ success: true, status: existing.rows[0].status, message: "Custom SMS request already processed.", customSms: existing.rows[0] });

        const inserted = await pool.query(
            `INSERT INTO custom_sms_messages
                (record_id, office_id, sender_user_id, client_name, phone_number, category, message, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING id, record_id, client_name, phone_number, message, status, sent_at, created_at`,
            [record.id, record.office_id, req.user?.id || null, record.name || "", phoneNumber, record.category || null, resolvedMessage, idempotencyKey]
        );
        const customSms = inserted.rows[0];

        try {
            const workflowResult = await sendToN8N({
                event_type: "CUSTOM_SMS",
                custom_sms_id: customSms.id,
                record_id: record.id,
                recordId: record.id,
                category: record.category,
                name: record.name,
                dateOfBirth: record.date_of_birth,
                dateOfDeath: record.date_of_death,
                phoneNumber,
                phone_number: phoneNumber,
                recipients: [phoneNumber],
                registrar: record.registrar,
                registrationDate: record.registration_date,
                caseStatus: record.status,
                office_id: record.office_id,
                message: resolvedMessage
            }, record.office_id);
            const result = normalizeSmsWorkflowResult(workflowResult);
            const updated = await pool.query(
                `UPDATE custom_sms_messages
                 SET status = $1::varchar, provider_response = $2::jsonb, error_message = $3,
                     sent_at = CASE WHEN $1::varchar = 'SENT' THEN CURRENT_TIMESTAMP ELSE sent_at END,
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $4
                 RETURNING id, record_id, client_name, phone_number, message, status, error_message, sent_at, created_at`,
                [result.status === "SENT" ? "SENT" : result.status === "ERROR" ? "FAILED" : "PENDING", JSON.stringify(result.rawResponse || {}), result.error || null, customSms.id]
            );
            await recordActivity({ request: req, userId: req.user?.id, name: req.user?.name, email: req.user?.email, role: req.user?.role, activityType: ACTIVITY_TYPES.SMS_ACTIVITY, recordId: record.id, branchId: record.branch_id, branchName: req.user?.branch, success: result.status === "SENT", details: `Custom SMS status: ${result.status}.` });
            return res.status(result.status === "ERROR" ? 502 : result.status === "SENDING" ? 202 : 200).json({ success: result.status !== "ERROR", status: result.status, message: result.error || (result.status === "SENT" ? "Custom SMS sent successfully." : "Custom SMS request accepted and is processing."), customSms: updated.rows[0] });
        } catch (error) {
            await pool.query("UPDATE custom_sms_messages SET status = 'FAILED', error_message = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2", [error.message, customSms.id]);
            return res.status(502).json({ success: false, status: "FAILED", message: error.message || "Unable to send custom SMS." });
        }
    } catch (error) {
        console.error("SEND CUSTOM SMS ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to send custom SMS." });
    }
};

const getCustomSmsHistory = async (req, res) => {
    try {
        const values = [];
        const officeFilter = isSystemSuperAdmin(req.user) ? "" : "WHERE c.office_id = $1";
        if (!isSystemSuperAdmin(req.user)) values.push(req.user.office_id || null);
        const result = await pool.query(
            `SELECT c.id, c.record_id, c.office_id, c.client_name, c.phone_number, c.category,
                    c.message, c.status, c.error_message, c.sent_at, c.created_at,
                    u.name AS sender_name
             FROM custom_sms_messages c
             LEFT JOIN users u ON u.id = c.sender_user_id
             ${officeFilter}
             ORDER BY c.created_at DESC LIMIT 100`,
            values
        );
        return res.json({ success: true, messages: result.rows });
    } catch (error) {
        console.error("GET CUSTOM SMS HISTORY ERROR:", error.message);
        return res.status(500).json({ success: false, message: "Unable to load custom SMS history." });
    }
};

module.exports = {
    createRecord,
    getRecords,
    getProcessingRecords,
    getDashboardSummary,
    getRecentTodayRecords,
    searchRecords,
    exportRecords,
    getRecordRegistrars,
    getSmsStatus,
    getRecordById,
    updateRecord,
    updateSmsDetails,
    markRecordReceived,
    approveRecord,
    approveProcessingRecord,
    deleteRecord,
    sendSms,
    sendCustomSms,
    getCustomSmsHistory,
    getCaseReceivedSmsNotifications,
    retryCaseReceivedSms
};
