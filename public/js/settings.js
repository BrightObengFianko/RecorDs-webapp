const token = localStorage.getItem("token");

if (!token) {
    window.location.href = "index.html";
}

const STORAGE_KEY = "recordSettings";
const STORAGE_PREFIX = `${STORAGE_KEY}:`;

const DEFAULT_SETTINGS = {
    profile: {
        id: "",
        fullName: "",
        emailAddress: "",
        phoneNumber: "",
        username: "",
        bio: "System administrator with full access to manage cases, users and system settings.",
        avatar: "",
        branch: "",
        branch_id: ""
    },
    appearance: {
        theme: "light",
        accent: "#5b4df5",
        compactMode: false,
        showAvatars: true,
        showStatusColors: true,
        enableAnimations: true
    },
    notificationPreferences: {
        RECORD_CREATED: true,
        RECORD_UPDATED: true,
        RECORD_APPROVED: true,
        RECORD_READY: true,
        RECORD_DELETED: true,
        RECORD_RESTORED: true,
        DUPLICATE_DETECTED: true,
        PENDING_APPROVAL: true,
        SMS_ACTIVITY: true,
        SMS_FAILED: true,
        SMS_SERVICE_UNAVAILABLE: true,
        SYNC_SUCCEEDED: true,
        SYNC_FAILED: true,
        OFFLINE_RECORDS_PENDING: true,
        USER_CREATED: true,
        USER_ENABLED: true,
        USER_DISABLED: true,
        BRANCH_ASSIGNMENT_CHANGED: true,
        SETTINGS_CHANGED: true,
        FAILED_LOGIN_ALERT: true,
        SYSTEM_ALERT: true
    },
    notificationDelivery: {
        soundEnabled: true,
        backgroundEnabled: true,
        volume: 0.6
    }
};

const profileForm = document.getElementById("profileForm");
const photoInput = document.getElementById("photoInput");
const photoTrigger = document.getElementById("photoTrigger");
const photoButton = document.getElementById("photoButton");
const profileSaveButton = document.getElementById("profileSaveButton");
const appearanceSaveButton = document.getElementById("appearanceSaveButton");
const toast = document.getElementById("toast");
const logoutButton = document.getElementById("logoutButton");
const sidebarAvatar = document.getElementById("sidebarAvatar");
const sidebarUserName = document.getElementById("sidebarUserName");
const sidebarUserRole = document.getElementById("sidebarUserRole");
const topAvatar = document.getElementById("topAvatar");
const profileAvatar = document.getElementById("profileAvatar");
const fullNameInput = document.getElementById("fullName");
const emailAddressInput = document.getElementById("emailAddress");
const phoneNumberInput = document.getElementById("phoneNumber");
const usernameInput = document.getElementById("username");
const bioInput = document.getElementById("bio");
const themeGrid = document.getElementById("themeGrid");
const accentSwatches = document.getElementById("accentSwatches");
const compactModeInput = document.getElementById("compactMode");
const showAvatarsInput = document.getElementById("showAvatars");
const showStatusColorsInput = document.getElementById("showStatusColors");
const enableAnimationsInput = document.getElementById("enableAnimations");
const notificationPreferenceInputs = [...document.querySelectorAll("[data-notification-preference]")];
const notificationSoundInput = document.getElementById("notificationSoundEnabled");
const backgroundNotificationInput = document.getElementById("backgroundNotificationsEnabled");
const notificationVolumeInput = document.getElementById("notificationVolume");
const testNotificationSoundButton = document.getElementById("testNotificationSound");
const notificationPreferencesSection = document.getElementById("notificationPreferencesSection");
const saveNotificationPreferencesButton = document.getElementById("saveNotificationPreferences");
const resetNotificationPreferencesButton = document.getElementById("resetNotificationPreferences");
const mySessionsList = document.getElementById("mySessionsList");
const sessionsSummary = document.getElementById("sessionsSummary");
const logoutAllDevicesButton = document.getElementById("logoutAllDevicesButton");
const activeDevicesSection = document.getElementById("sessions");
const officeSmsSettingsSection = document.getElementById("officeSmsSettingsSection");
const officeSmsSettingsTitle = document.getElementById("officeSmsSettingsTitle");
const officeSmsSettingsDescription = document.getElementById("officeSmsSettingsDescription");
const officeSmsOfficeSelector = document.getElementById("officeSmsOfficeSelector");
const officeSmsOfficeSelect = document.getElementById("officeSmsOfficeSelect");
const officeSmsApiKeyInput = document.getElementById("officeSmsApiKey");
const officeSmsSenderIdInput = document.getElementById("officeSmsSenderId");
const officeSmsSettingsStatus = document.getElementById("officeSmsSettingsStatus");
const caseReceivedSmsEnabled = document.getElementById("caseReceivedSmsEnabled");
const saveOfficeSmsSettingsButton = document.getElementById("saveOfficeSmsSettings");
const testOfficeSmsSettingsButton = document.getElementById("testOfficeSmsSettings");
const disconnectOfficeSmsSettingsButton = document.getElementById("disconnectOfficeSmsSettings");
const officeSmsCredentials = document.getElementById("officeSmsCredentials");
const officeSmsAdminActions = document.getElementById("officeSmsAdminActions");

const systemThemeQuery = window.matchMedia("(prefers-color-scheme: dark)");
let toastTimer = null;
let currentUserRole = "";
let currentUserId = "";
let currentUserEmail = "";
let currentUserOfficeId = "";
let caseReceivedSmsSaving = false;
let state = null;

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

try {
    const cachedUser = JSON.parse(localStorage.getItem("user") || "null");

    if (cachedUser && typeof cachedUser === "object" && cachedUser.role) {
        currentUserRole = cachedUser.role;
    }

    if (cachedUser && typeof cachedUser === "object") {
        currentUserId = cachedUser.id || "";
        currentUserEmail = cachedUser.email || "";
        currentUserOfficeId = cachedUser.office_id || "";
    }
} catch (error) {
    console.error("Unable to read cached user:", error);
}

function readStoredUser() {
    try {
        const raw = localStorage.getItem("user");
        return raw ? JSON.parse(raw) : null;
    } catch (error) {
        console.error("Unable to read stored user:", error);
        return null;
    }
}

function getSettingsStorageKey() {
    const storedUser = readStoredUser();
    const identity = String(
        storedUser?.id ||
        currentUserId ||
        storedUser?.email ||
        currentUserEmail ||
        ""
    )
        .trim()
        .toLowerCase();

    return identity
        ? `${STORAGE_PREFIX}${identity}`
        : STORAGE_KEY;
}

function parseSettings(raw, includeProfile) {
    if (!raw) {
        return null;
    }

    const parsed = JSON.parse(raw);
    const settings = cloneDefaults();

    if (parsed && typeof parsed === "object" && parsed.appearance && typeof parsed.appearance === "object") {
        settings.appearance = {
            ...settings.appearance,
            ...parsed.appearance
        };
    }

    if (
        includeProfile &&
        parsed &&
        typeof parsed === "object" &&
        parsed.profile &&
        typeof parsed.profile === "object"
    ) {
        settings.profile = {
            ...settings.profile,
            ...parsed.profile
        };
    }

    settings.appearance.theme = ["light", "dark", "system"].includes(settings.appearance.theme)
        ? settings.appearance.theme
        : DEFAULT_SETTINGS.appearance.theme;
    settings.appearance.accent = normalizeHex(settings.appearance.accent);
    settings.appearance.compactMode = Boolean(settings.appearance.compactMode);
    settings.appearance.showAvatars = settings.appearance.showAvatars !== false;
    settings.appearance.showStatusColors = settings.appearance.showStatusColors !== false;
    settings.appearance.enableAnimations = settings.appearance.enableAnimations !== false;
    settings.notificationPreferences = {
        ...DEFAULT_SETTINGS.notificationPreferences,
        ...(parsed.notificationPreferences && typeof parsed.notificationPreferences === "object"
            ? parsed.notificationPreferences
            : {})
    };
    Object.keys(settings.notificationPreferences).forEach(type => {
        settings.notificationPreferences[type] = settings.notificationPreferences[type] !== false;
    });
    settings.notificationDelivery = {
        ...DEFAULT_SETTINGS.notificationDelivery,
        ...(parsed.notificationDelivery && typeof parsed.notificationDelivery === "object"
            ? parsed.notificationDelivery
            : {})
    };
    settings.notificationDelivery.soundEnabled = settings.notificationDelivery.soundEnabled !== false;
    settings.notificationDelivery.backgroundEnabled = settings.notificationDelivery.backgroundEnabled !== false;
    settings.notificationDelivery.volume = Math.min(1, Math.max(0, Number.isFinite(Number(settings.notificationDelivery.volume)) ? Number(settings.notificationDelivery.volume) : 0.6));

    return settings;
}

function cloneDefaults() {
    return {
        profile: { ...DEFAULT_SETTINGS.profile },
        appearance: { ...DEFAULT_SETTINGS.appearance },
        notificationPreferences: { ...DEFAULT_SETTINGS.notificationPreferences },
        notificationDelivery: { ...DEFAULT_SETTINGS.notificationDelivery }
    };
}

function mergeSettings(base, stored) {
    if (!stored || typeof stored !== "object") {
        return base;
    }

    if (stored.profile && typeof stored.profile === "object") {
        const cachedAvatar = base.profile.avatar;
        base.profile = {
            ...base.profile,
            ...stored.profile
        };

        if (!base.profile.avatar && cachedAvatar) {
            base.profile.avatar = cachedAvatar;
        }
    }

    if (stored.appearance && typeof stored.appearance === "object") {
        base.appearance = {
            ...base.appearance,
            ...stored.appearance
        };
    }

    if (stored.notificationPreferences && typeof stored.notificationPreferences === "object") {
        base.notificationPreferences = {
            ...base.notificationPreferences,
            ...stored.notificationPreferences
        };
    }

    if (stored.notificationDelivery && typeof stored.notificationDelivery === "object") {
        base.notificationDelivery = {
            ...base.notificationDelivery,
            ...stored.notificationDelivery
        };
    }

    return base;
}

function loadSettings() {
    try {
        const userKey = getSettingsStorageKey();
        const userRaw = userKey === STORAGE_KEY
            ? localStorage.getItem(STORAGE_KEY)
            : localStorage.getItem(userKey);
        const legacyRaw = userKey === STORAGE_KEY
            ? null
            : localStorage.getItem(STORAGE_KEY);
        const raw = userRaw || legacyRaw;

        if (!raw) {
            return cloneDefaults();
        }

        return parseSettings(raw, Boolean(userRaw)) || cloneDefaults();
    } catch (error) {
        console.error("Unable to read settings:", error);
        return cloneDefaults();
    }
}

function toBoolean(value, fallback) {
    if (typeof value === "boolean") {
        return value;
    }

    return fallback;
}

function saveSettings() {
    localStorage.setItem(getSettingsStorageKey(), JSON.stringify(state));
}

function mergeServerSettings(serverSettings) {
    if (!serverSettings || typeof serverSettings !== "object") {
        return;
    }

    state = mergeSettings(state || cloneDefaults(), serverSettings);
    saveSettings();
}

async function persistSettingsToServer() {
    const response = await fetch("/api/auth/settings", {
        method: "PATCH",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json"
        },
        body: JSON.stringify(state)
    });
    const data = await response.json().catch(() => ({}));

    if (response.status === 401 || response.status === 403) {
        localStorage.removeItem("token");
        localStorage.removeItem("user");
        window.location.href = "index.html";
        throw new Error("Your session has expired.");
    }

    if (!response.ok || !data.settings) {
        throw new Error(data.message || "Unable to save account settings.");
    }

    mergeServerSettings(data.settings);
    return state;
}

function normalizeHex(value) {
    const raw = String(value || "").trim();

    if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw)) {
        return DEFAULT_SETTINGS.appearance.accent;
    }

    if (raw.length === 4) {
        const [, r, g, b] = raw;
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }

    return raw.toLowerCase();
}

function hexToRgb(hex) {
    const normalized = normalizeHex(hex).slice(1);
    const value = parseInt(normalized, 16);

    return [
        (value >> 16) & 255,
        (value >> 8) & 255,
        value & 255
    ];
}

function darkenHex(hex, factor) {
    const [red, green, blue] = hexToRgb(hex);

    const nextRed = Math.max(0, Math.min(255, Math.round(red * factor)));
    const nextGreen = Math.max(0, Math.min(255, Math.round(green * factor)));
    const nextBlue = Math.max(0, Math.min(255, Math.round(blue * factor)));

    return `rgb(${nextRed}, ${nextGreen}, ${nextBlue})`;
}

function toRgba(hex, alpha) {
    const [red, green, blue] = hexToRgb(hex);
    return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function getInitial(name) {
    const value = String(name || "").trim();
    if (!value) {
        return "R";
    }
    return value.charAt(0).toUpperCase();
}

function setAvatar(element, image, label) {
    if (!element) {
        return;
    }

    const safeImage = /^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(
        String(image || "")
    )
        ? image
        : "";

    if (safeImage) {
        element.classList.remove("logo-avatar");
        element.classList.add("has-photo");
        element.style.backgroundImage = `url("${safeImage}")`;
        element.style.backgroundSize = "cover";
        element.style.backgroundPosition = "center";
        element.style.backgroundRepeat = "no-repeat";
        element.style.backgroundColor = "transparent";
        element.textContent = "";
        return;
    }

    element.classList.add("logo-avatar");
    element.classList.remove("has-photo");
    element.style.backgroundImage = 'url("/assets/record-verification-logo.png")';
    element.style.backgroundSize = "cover";
    element.style.backgroundPosition = "center";
    element.style.backgroundRepeat = "no-repeat";
    element.style.backgroundColor = "#ffffff";
    element.textContent = "";
}

function showToast(message) {
    if (!toast) {
        return;
    }

    toast.textContent = message;
    toast.classList.add("is-visible");

    window.clearTimeout(toastTimer);

    toastTimer = window.setTimeout(() => {
        toast.classList.remove("is-visible");
    }, 2200);
}

function resolveTheme(preference) {
    if (preference === "dark") {
        return "dark";
    }

    if (preference === "system") {
        return systemThemeQuery.matches ? "dark" : "light";
    }

    return "light";
}

function applyAccent(accent) {
    const normalizedAccent = normalizeHex(accent);
    const [red, green, blue] = hexToRgb(normalizedAccent);
    const luminance = (red * 299 + green * 587 + blue * 114) / 1000;
    const isLightAccent = luminance >= 190;
    const isVeryLightAccent = (red + green + blue) / 3 >= 245;
    const accentSoft = isVeryLightAccent
        ? "rgba(15, 23, 42, 0.06)"
        : toRgba(normalizedAccent, 0.14);

    document.documentElement.style.setProperty("--accent", normalizedAccent);
    document.documentElement.style.setProperty("--accent-soft", accentSoft);
    document.documentElement.style.setProperty("--accent-strong", darkenHex(normalizedAccent, 0.82));
    document.documentElement.style.setProperty(
        "--accent-foreground",
        isLightAccent ? "#0f172a" : "#ffffff"
    );
    document.documentElement.style.setProperty(
        "--accent-ink",
        isLightAccent ? "#0f172a" : normalizedAccent
    );
}

function applyTheme(preference) {
    const theme = resolveTheme(preference);
    document.documentElement.dataset.theme = theme;
}

function applyPageClasses() {
    document.body.classList.toggle("compact-mode", Boolean(state.appearance.compactMode));
    document.body.classList.toggle("reduced-motion", !Boolean(state.appearance.enableAnimations));
}

function syncThemeCards() {
    const cards = document.querySelectorAll(".theme-card");

    cards.forEach(card => {
        const input = card.querySelector('input[name="theme"]');
        card.classList.toggle("is-selected", Boolean(input && input.checked));
    });
}

function syncAccentSwatches() {
    const swatches = document.querySelectorAll(".accent-swatch");

    swatches.forEach(swatch => {
        const input = swatch.querySelector('input[name="accent"]');
        swatch.classList.toggle("is-selected", Boolean(input && input.checked));
    });
}

function fillMissingProfileData(user) {
    if (!user || typeof user !== "object") {
        return;
    }

    if (!state.profile.id) {
        state.profile.id = user.id || "";
    }

    if (!state.profile.fullName) {
        state.profile.fullName = user.name || "";
    }

    if (!state.profile.emailAddress) {
        state.profile.emailAddress = user.email || "";
    }

    if (!state.profile.phoneNumber) {
        state.profile.phoneNumber = user.phoneNumber || "";
    }

    if (!state.profile.username) {
        const baseName = user.username || user.name || user.email || "";
        state.profile.username = String(baseName)
            .split("@")[0]
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "");
    }

    if (!state.profile.bio && user.bio) {
        state.profile.bio = user.bio;
    }

    if (!state.profile.avatar) {
        state.profile.avatar = user.avatar || "";
    }

    if (!state.profile.branch && user.branch) {
        state.profile.branch = user.branch;
    }

    if (!state.profile.branch_id && user.branch_id) {
        state.profile.branch_id = user.branch_id;
    }

    if (!state.profile.bio && String(user.role || "").toLowerCase() === "admin") {
        state.profile.bio = DEFAULT_SETTINGS.profile.bio;
    }

    currentUserRole = user.role || currentUserRole;
}

function updateAvatarViews() {
    const displayName = state.profile.fullName || "";
    const avatarLabel = getInitial(displayName || "RecorDs");
    const photo = state.profile.avatar || "";

    setAvatar(profileAvatar, photo, avatarLabel);
    setAvatar(topAvatar, photo, avatarLabel);
    setAvatar(sidebarAvatar, photo, avatarLabel);
}

function updateFormFields() {
    fullNameInput.value = state.profile.fullName || "";
    emailAddressInput.value = state.profile.emailAddress || "";
    phoneNumberInput.value = state.profile.phoneNumber || "";
    usernameInput.value = state.profile.username || "";
    bioInput.value = state.profile.bio || "";

    const themeInputs = document.querySelectorAll('input[name="theme"]');
    themeInputs.forEach(input => {
        input.checked = input.value === state.appearance.theme;
    });

    const accentInputs = document.querySelectorAll('input[name="accent"]');
    accentInputs.forEach(input => {
        input.checked = normalizeHex(input.value) === normalizeHex(state.appearance.accent);
    });

    compactModeInput.checked = Boolean(state.appearance.compactMode);
    showAvatarsInput.checked = Boolean(state.appearance.showAvatars);
    showStatusColorsInput.checked = Boolean(state.appearance.showStatusColors);
    enableAnimationsInput.checked = Boolean(state.appearance.enableAnimations);
    notificationPreferenceInputs.forEach(input => {
        input.checked = state.notificationPreferences[input.dataset.notificationPreference] !== false;
    });
    if (notificationSoundInput) notificationSoundInput.checked = state.notificationDelivery.soundEnabled !== false;
    if (backgroundNotificationInput) backgroundNotificationInput.checked = state.notificationDelivery.backgroundEnabled !== false;
    if (notificationVolumeInput) notificationVolumeInput.value = String(Math.round((state.notificationDelivery.volume ?? 0.6) * 100));
    const isAdmin = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_") === "admin";
    if (notificationPreferencesSection) {
        notificationPreferencesSection.hidden = !isAdmin;
        notificationPreferencesSection.setAttribute("aria-hidden", String(!isAdmin));
    }

    const adminPreferences = document.querySelector(".notification-admin-preferences");
    if (adminPreferences) {
        adminPreferences.hidden = !isAdmin;
        adminPreferences.setAttribute("aria-hidden", String(!isAdmin));
    }

    syncThemeCards();
    syncAccentSwatches();
}

function renderSettings() {
    updateFormFields();
    updateAvatarViews();
    applyAccent(state.appearance.accent);
    applyTheme(state.appearance.theme);
    applyPageClasses();
    const normalizedRole = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const isOfficeAdmin = normalizedRole === "office_admin";
    if (activeDevicesSection) {
        activeDevicesSection.hidden = !isOfficeAdmin;
        activeDevicesSection.setAttribute("aria-hidden", String(!isOfficeAdmin));
    }
    const isSystemSuperAdmin = normalizedRole === "system_super_admin";
    const canManageOfficeSms = isSystemSuperAdmin;
    const canManageCaseReceivedSms = isSystemSuperAdmin || (["admin", "office_admin", "staff", "office_staff", "branch_staff"].includes(normalizedRole) && Boolean(currentUserOfficeId || readStoredUser()?.office_id));
    const restrictedOfficeSms = canManageCaseReceivedSms && !isSystemSuperAdmin;
    officeSmsSettingsSection?.classList.toggle("office-sms-restricted", restrictedOfficeSms);
    if (officeSmsSettingsTitle) officeSmsSettingsTitle.textContent = restrictedOfficeSms ? "SMS Notifications" : "Office SMS Settings";
    if (officeSmsSettingsDescription) officeSmsSettingsDescription.textContent = restrictedOfficeSms
        ? ""
        : "Connect this office's Arkesel account. Credentials are encrypted and never displayed.";
    if (officeSmsSettingsStatus) officeSmsSettingsStatus.hidden = restrictedOfficeSms;
    if (officeSmsOfficeSelector) {
        officeSmsOfficeSelector.hidden = !isSystemSuperAdmin;
        officeSmsOfficeSelector.setAttribute("aria-hidden", String(!isSystemSuperAdmin));
    }
    if (officeSmsSettingsSection) {
        officeSmsSettingsSection.hidden = !canManageCaseReceivedSms;
        officeSmsSettingsSection.setAttribute("aria-hidden", String(!canManageCaseReceivedSms));
    }
    if (officeSmsCredentials) {
        officeSmsCredentials.hidden = !canManageOfficeSms;
        officeSmsCredentials.setAttribute("aria-hidden", String(!canManageOfficeSms));
    }
    if (officeSmsSettingsStatus) officeSmsSettingsStatus.setAttribute("aria-hidden", String(restrictedOfficeSms));
    if (officeSmsAdminActions) {
        officeSmsAdminActions.hidden = !canManageOfficeSms;
        officeSmsAdminActions.setAttribute("aria-hidden", String(!canManageOfficeSms));
    }
}

async function loadOfficeSmsSettings() {
    if (!officeSmsSettingsSection || officeSmsSettingsSection.hidden) return;
    const normalizedRole = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const selectedOfficeId = normalizedRole === "system_super_admin"
        ? officeSmsOfficeSelect?.value
        : "";
    if (normalizedRole === "system_super_admin" && !selectedOfficeId) {
        officeSmsSettingsStatus.textContent = "Select an office to manage SMS settings.";
        return;
    }
    try {
        const query = selectedOfficeId ? `?office_id=${encodeURIComponent(selectedOfficeId)}&ts=${Date.now()}` : `?ts=${Date.now()}`;
        const data = await sessionRequest(`/api/sms/office-config${query}`);
        const configuration = data?.configuration || {};
        officeSmsSettingsStatus.textContent = `Status: ${String(configuration.status || "NOT_CONFIGURED").replace(/_/g, " ")}${configuration.last_tested_at ? ` | Last tested: ${formatSessionDate(configuration.last_tested_at)}` : ""}`;
        officeSmsSenderIdInput.value = configuration.sender_id || "";
        if (caseReceivedSmsEnabled) caseReceivedSmsEnabled.checked = configuration.case_received_sms_enabled !== false;
    } catch (error) {
        officeSmsSettingsStatus.textContent = error.message || "Unable to load SMS settings.";
    }
}

function startOfficeSmsSettingsRefresh() {
    const refresh = () => {
        if (!document.hidden) loadOfficeSmsSettings().catch(() => {});
    };
    document.addEventListener("visibilitychange", refresh);
    window.setInterval(refresh, 30000);
}

async function loadOfficeSmsOffices() {
    if (!officeSmsOfficeSelect) return;
    const data = await sessionRequest(`/api/admin/offices?ts=${Date.now()}`);
    const offices = Array.isArray(data?.offices) ? data.offices : [];
    const previous = localStorage.getItem("recordSmsOfficeId") || "";
    officeSmsOfficeSelect.innerHTML = `<option value="">Select office</option>` + offices
        .map(office => `<option value="${escapeHtml(office.id)}">${escapeHtml(office.name)} (${escapeHtml(office.code)})</option>`)
        .join("");
    if (offices.some(office => String(office.id) === previous)) {
        officeSmsOfficeSelect.value = previous;
    } else if (offices.length === 1) {
        officeSmsOfficeSelect.value = String(offices[0].id);
    }
}

async function saveOfficeSmsConfiguration() {
    const officeId = officeSmsOfficeSelect?.value || "";
    const data = await sessionRequest("/api/sms/office-config", {
        method: "PUT",
        body: JSON.stringify({
            api_key: officeSmsApiKeyInput.value.trim(),
            sender_id: officeSmsSenderIdInput.value.trim(),
            case_received_sms_enabled: caseReceivedSmsEnabled?.checked !== false,
            ...(officeId ? { office_id: officeId } : {})
        })
    });
    officeSmsApiKeyInput.value = "";
    officeSmsSettingsStatus.textContent = `Status: ${String(data?.configuration?.status || "PENDING_VERIFICATION").replace(/_/g, " ")}`;
    showToast(data?.configuration?.status === "ACTIVE"
        ? "Office SMS settings saved and verified."
        : "Office SMS settings saved. Complete the required credentials to activate SMS.");
}

async function saveCaseReceivedSmsToggle() {
    const enabled = caseReceivedSmsEnabled?.checked === true;
    const officeId = officeSmsOfficeSelect?.value || "";
    await sessionRequest("/api/sms/case-received-toggle", {
        method: "PATCH",
        body: JSON.stringify({ case_received_sms_enabled: enabled, ...(officeId ? { office_id: officeId } : {}) })
    });
    officeSmsSettingsStatus.textContent = enabled ? "Case recorded SMS: ON" : "Case recorded SMS: OFF";
    showToast(enabled ? "Case recorded SMS enabled." : "Case recorded SMS disabled.");
}

async function testOfficeSmsConfiguration() {
    const officeId = officeSmsOfficeSelect?.value || "";
    const data = await sessionRequest("/api/sms/office-config/test", { method: "POST", body: JSON.stringify(officeId ? { office_id: officeId } : {}) });
    officeSmsSettingsStatus.textContent = `Status: ACTIVE${data?.balance === null || data?.balance === undefined ? "" : ` | Balance: ${data.balance}`}`;
    showToast("Arkesel connection verified.");
}

async function disconnectOfficeSmsConfiguration() {
    const confirmed = await window.ConfirmDialog?.show("Disconnect this office's Arkesel SMS account?", "Disconnect SMS", "Disconnect");
    if (!confirmed) return;
    const officeId = officeSmsOfficeSelect?.value || "";
    await sessionRequest("/api/sms/office-config", { method: "DELETE", body: JSON.stringify(officeId ? { office_id: officeId } : {}) });
    officeSmsApiKeyInput.value = "";
    officeSmsSenderIdInput.value = "";
    officeSmsSettingsStatus.textContent = "Status: DISCONNECTED";
    showToast("Office SMS account disconnected.");
}

function persistUserCache() {
    const user = {
        id: state.profile.id || currentUserId || "",
        name: state.profile.fullName || "Admin",
        email: state.profile.emailAddress || currentUserEmail || "",
        role: currentUserRole || "Staff",
        office_id: currentUserOfficeId || "",
        // Keep the image in the settings record instead of duplicating it in user cache.
        avatar: "",
        phoneNumber: state.profile.phoneNumber || "",
        username: state.profile.username || "",
        bio: state.profile.bio || "",
        branch: state.profile.branch || "",
        branch_id: state.profile.branch_id || "",
        accountSettings: {
            notificationDelivery: { ...state.notificationDelivery },
            notificationPreferences: { ...state.notificationPreferences }
        }
    };

    localStorage.setItem("user", JSON.stringify(user));

    if (window.RecordProfile && typeof window.RecordProfile.applyProfile === "function") {
        // The avatar is stored in per-user settings, but the shared shell
        // still needs the current image when it reapplies the profile.
        window.RecordProfile.applyProfile({
            ...user,
            avatar: state.profile.avatar || ""
        });
    }

    return user;
}

async function loadAuthenticatedUser() {
    try {
        const response = await fetch("/api/auth/me", {
            method: "GET",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json"
            }
        });

    if (response.status === 401 || response.status === 403) {
            localStorage.removeItem("token");
            localStorage.removeItem("offlineSyncCredential");
            localStorage.removeItem("user");
            window.location.href = "index.html";
            return;
        }

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.message || "Unable to load account data.");
        }

        const user = data.user || data;

        if (user && typeof user === "object") {
            currentUserId = user.id || currentUserId;
            currentUserEmail = user.email || currentUserEmail;
            currentUserRole = user.role || currentUserRole;
            currentUserOfficeId = user.office_id || currentUserOfficeId;
            if (user.accountSettings) {
                mergeServerSettings(user.accountSettings);
            } else {
                fillMissingProfileData(user);
            }
            if (!state.profile.avatar && user.avatar) {
                state.profile.avatar = user.avatar;
            }
            persistUserCache();
            updateAvatarViews();
            updateFormFields();
        }
    } catch (error) {
        console.error("Unable to load authenticated user:", error);
    }
}

function formatSessionDate(value) {
    if (!value) return "-";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "-" : date.toLocaleString("en-GB");
}

async function sessionRequest(url, options = {}) {
    const response = await fetch(url, {
        ...options,
        cache: "no-store",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            ...(options.headers || {})
        }
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) {
        localStorage.removeItem("token");
        localStorage.removeItem("user");
        window.location.href = "index.html";
        return null;
    }
    if (!response.ok) throw new Error(data.message || "Unable to manage active devices.");
    return data;
}

async function loadMySessions() {
    const normalizedRole = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!mySessionsList || !sessionsSummary || normalizedRole !== "office_admin") return;
    try {
        const data = await sessionRequest("/api/auth/sessions");
        if (!data) return;
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        sessionsSummary.textContent = `${sessions.length} active of ${data.max_devices || 2} allowed`;
        mySessionsList.innerHTML = sessions.length
            ? sessions.map(session => `
                <article class="session-card">
                    <div class="session-card-copy">
                        <strong>${escapeHtml(session.device_name || "Unknown device")}</strong>
                        <span>${escapeHtml(session.browser || "Unknown browser")} - ${escapeHtml(session.operating_system || "Unknown")}</span>
                        <small>Signed in: ${escapeHtml(formatSessionDate(session.created_at))}<br>Last active: ${escapeHtml(formatSessionDate(session.last_active_at))}</small>
                    </div>
                    ${session.is_current
                        ? '<span class="session-current">This device</span>'
                        : `<button class="outline-button session-revoke-button" type="button" data-session-id="${escapeHtml(session.session_id)}">Log Out</button>`}
                </article>
            `).join("")
            : '<p class="sessions-empty">No active devices found.</p>';
    } catch (error) {
        sessionsSummary.textContent = "Unable to load active devices";
        mySessionsList.innerHTML = `<p class="sessions-empty">${escapeHtml(error.message)}</p>`;
    }
}

async function revokeMySession(sessionId) {
    const confirmed = await ConfirmDialog.show(
        "The selected device will be signed out of your account.",
        "Log out this device?",
        "Log Out"
    );
    if (!confirmed) return;
    try {
        await sessionRequest(`/api/auth/sessions/${encodeURIComponent(sessionId)}/revoke`, { method: "POST" });
        showToast("Device logged out.");
        await loadMySessions();
    } catch (error) {
        showToast(error.message || "Unable to log out device.");
    }
}

async function revokeAllOtherSessions() {
    const confirmed = await ConfirmDialog.show(
        "All active devices, including this one, will be signed out.",
        "Log out all devices?",
        "Log Out All"
    );
    if (!confirmed) return;
    try {
        await sessionRequest("/api/auth/sessions/revoke-all", { method: "POST" });
        localStorage.removeItem("token");
        localStorage.removeItem("user");
        window.location.href = "index.html";
    } catch (error) {
        showToast(error.message || "Unable to log out devices.");
    }
}

async function saveProfileFromForm() {
    const previousState = JSON.parse(JSON.stringify(state));
    state.profile.fullName = fullNameInput.value.trim();
    state.profile.emailAddress = emailAddressInput.value.trim();
    state.profile.phoneNumber = phoneNumberInput.value.trim();
    state.profile.username = usernameInput.value.trim();
    state.profile.bio = bioInput.value.trim();

    if (!state.profile.username) {
        state.profile.username = String(state.profile.fullName || state.profile.emailAddress || "")
            .split("@")[0]
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "");
    }

    if (sidebarUserName) {
        sidebarUserName.textContent = state.profile.fullName || "Admin";
    }

    if (sidebarUserRole) {
        sidebarUserRole.textContent = currentUserRole || "Staff";
    }

    updateAvatarViews();
    persistUserCache();
    saveSettings();

    try {
        await persistSettingsToServer();
        showToast("Profile saved.");
    } catch (error) {
        state = previousState;
        renderSettings();
        persistUserCache();
        showToast(error.message || "Unable to save profile.");
    }
}

async function saveAppearanceFromForm() {
    const previousState = JSON.parse(JSON.stringify(state));
    const selectedTheme = document.querySelector('input[name="theme"]:checked');
    const selectedAccent = document.querySelector('input[name="accent"]:checked');

    state.appearance.theme = selectedTheme ? selectedTheme.value : "light";
    state.appearance.accent = selectedAccent ? normalizeHex(selectedAccent.value) : DEFAULT_SETTINGS.appearance.accent;
    state.appearance.compactMode = compactModeInput.checked;
    state.appearance.showAvatars = showAvatarsInput.checked;
    state.appearance.showStatusColors = showStatusColorsInput.checked;
    state.appearance.enableAnimations = enableAnimationsInput.checked;

    applyAccent(state.appearance.accent);
    applyTheme(state.appearance.theme);
    applyPageClasses();
    syncThemeCards();
    syncAccentSwatches();
    saveSettings();

    try {
        await persistSettingsToServer();
        showToast("Appearance saved.");
    } catch (error) {
        state = previousState;
        renderSettings();
        persistUserCache();
        showToast(error.message || "Unable to save appearance.");
    }
}

async function saveNotificationPreferences() {
    if (String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_") !== "admin") {
        showToast("Notification Preferences are available to Admin users only.");
        return;
    }

    const previousState = JSON.parse(JSON.stringify(state));
    notificationPreferenceInputs.forEach(input => {
        state.notificationPreferences[input.dataset.notificationPreference] = input.checked;
    });
    saveSettings();
    try {
        await persistSettingsToServer();
        showToast("Notification preferences updated.");
    } catch (error) {
        state = previousState;
        renderSettings();
        persistUserCache();
        showToast(error.message || "Unable to update notification preferences.");
    }
}

async function saveNotificationDelivery() {
    const previousState = JSON.parse(JSON.stringify(state));
    state.notificationDelivery = {
        soundEnabled: notificationSoundInput?.checked !== false,
        backgroundEnabled: backgroundNotificationInput?.checked !== false,
        volume: Math.min(1, Math.max(0, Number(notificationVolumeInput?.value || 60) / 100))
    };
    saveSettings();
    try {
        await persistSettingsToServer();
        window.dispatchEvent(new CustomEvent("record:notification-preferences-updated", { detail: state.notificationDelivery }));
        persistUserCache();
        try {
            if (state.notificationDelivery.backgroundEnabled) {
                await window.RecordPushNotifications?.enable?.();
            } else {
                await window.RecordPushNotifications?.disable?.();
            }
            showToast("Notification delivery settings updated.");
        } catch (error) {
            showToast(`Settings saved. ${error.message || "Background notifications could not be updated."}`);
        }
    } catch (error) {
        state = previousState;
        renderSettings();
        persistUserCache();
        showToast(error.message || "Unable to update notification delivery settings.");
    }
}

async function resetNotificationPreferences() {
    if (String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_") !== "admin") {
        showToast("Notification Preferences are available to Admin users only.");
        return;
    }

    const confirmed = await window.ConfirmDialog?.show(
        "Restore your role-appropriate notification defaults? Existing notifications and audit logs will not be deleted.",
        "Reset Notification Preferences",
        "Reset Defaults",
        "Cancel"
    );
    if (!confirmed) return;
    state.notificationPreferences = { ...DEFAULT_SETTINGS.notificationPreferences };
    renderSettings();
    saveSettings();
    try {
        await persistSettingsToServer();
        showToast("Notification preferences reset.");
    } catch (error) {
        showToast(error.message || "Unable to reset notification preferences.");
    }
}

function optimizeProfilePhoto(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();

        reader.onload = () => {
            const source = String(reader.result || "");
            const image = new Image();

            image.onload = () => {
                // The API stores avatars in account_settings and caps the data
                // URL at 750,000 characters. Leave headroom for future metadata
                // and retry smaller dimensions/quality until it fits.
                const maxDataUrlLength = 700000;
                const sizes = [512, 448, 384, 320];
                const qualities = [0.82, 0.7, 0.58, 0.45];
                const sourceSize = Math.max(image.naturalWidth, image.naturalHeight);

                for (const maxSize of sizes) {
                    const scale = Math.min(1, maxSize / Math.max(1, sourceSize));
                    const width = Math.max(1, Math.round(image.naturalWidth * scale));
                    const height = Math.max(1, Math.round(image.naturalHeight * scale));
                    const canvas = document.createElement("canvas");

                    canvas.width = width;
                    canvas.height = height;

                    const context = canvas.getContext("2d");
                    if (!context) {
                        reject(new Error("Unable to process the selected photo."));
                        return;
                    }

                    context.drawImage(image, 0, 0, width, height);
                    for (const quality of qualities) {
                        const optimized = canvas.toDataURL("image/jpeg", quality);
                        if (optimized.length <= maxDataUrlLength) {
                            resolve(optimized);
                            return;
                        }
                    }
                }

                reject(new Error("Photo is too detailed. Please choose a smaller image."));
            };

            image.onerror = () => reject(new Error("Unable to read the selected photo."));
            image.src = source;
        };

        reader.onerror = () => reject(new Error("Unable to read the selected photo."));
        reader.readAsDataURL(file);
    });
}

async function handlePhotoSelection(file) {
    if (!file) {
        return;
    }

    if (file.size > 2 * 1024 * 1024) {
        showToast("Photo must be 2MB or smaller.");
        return;
    }

    if (!/^image\/(png|jpe?g|gif|webp)$/i.test(file.type)) {
        showToast("Please select a PNG, JPG, GIF, or WebP image.");
        return;
    }

    const previousState = JSON.parse(JSON.stringify(state));

    try {
        state.profile.avatar = await optimizeProfilePhoto(file);
        updateAvatarViews();
        persistUserCache();
        saveSettings();
        await persistSettingsToServer();
        showToast("Photo updated.");
    } catch (error) {
        state = previousState;
        renderSettings();
        persistUserCache();
        console.error("Unable to save profile photo:", error);
        showToast(error.message || "Unable to save the selected photo.");
    }
}

function bindEvents() {
    if (photoTrigger) {
        photoTrigger.addEventListener("click", () => photoInput.click());
    }

    if (photoButton) {
        photoButton.addEventListener("click", () => photoInput.click());
    }

    if (photoInput) {
        photoInput.addEventListener("change", () => {
            const file = photoInput.files && photoInput.files[0];
            handlePhotoSelection(file);
            photoInput.value = "";
        });
    }

    if (profileForm) {
        profileForm.addEventListener("submit", async event => {
            event.preventDefault();
            profileSaveButton.disabled = true;
            try {
                await saveProfileFromForm();
            } finally {
                profileSaveButton.disabled = false;
            }
        });
    }

    if (appearanceSaveButton) {
        appearanceSaveButton.addEventListener("click", async () => {
            appearanceSaveButton.disabled = true;
            try {
                await saveAppearanceFromForm();
            } finally {
                appearanceSaveButton.disabled = false;
            }
        });
    }

    saveNotificationPreferencesButton?.addEventListener("click", async () => {
        saveNotificationPreferencesButton.disabled = true;
        try {
            await saveNotificationPreferences();
        } finally {
            saveNotificationPreferencesButton.disabled = false;
        }
    });
    document.getElementById("saveNotificationDelivery")?.addEventListener("click", async event => {
        event.currentTarget.disabled = true;
        try { await saveNotificationDelivery(); } finally { event.currentTarget.disabled = false; }
    });
    testNotificationSoundButton?.addEventListener("click", () => {
        window.RecordPushNotifications?.testSound?.(Number(notificationVolumeInput?.value || 60) / 100);
    });
    resetNotificationPreferencesButton?.addEventListener("click", resetNotificationPreferences);
    saveOfficeSmsSettingsButton?.addEventListener("click", async () => {
        saveOfficeSmsSettingsButton.disabled = true;
        try { await saveOfficeSmsConfiguration(); } catch (error) { showToast(error.message || "Unable to save SMS settings."); } finally { saveOfficeSmsSettingsButton.disabled = false; }
    });
    caseReceivedSmsEnabled?.addEventListener("change", async () => {
        const normalizedRole = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
        if (["admin", "office_admin", "staff", "office_staff", "branch_staff"].includes(normalizedRole) && !caseReceivedSmsSaving) {
            const previousValue = !caseReceivedSmsEnabled.checked;
            caseReceivedSmsSaving = true;
            caseReceivedSmsEnabled.disabled = true;
            try {
                await saveCaseReceivedSmsToggle();
            } catch (error) {
                caseReceivedSmsEnabled.checked = previousValue;
                showToast(error.message || "Unable to update the case recorded SMS setting.");
            } finally {
                caseReceivedSmsSaving = false;
                caseReceivedSmsEnabled.disabled = false;
            }
        }
    });
    testOfficeSmsSettingsButton?.addEventListener("click", async () => {
        testOfficeSmsSettingsButton.disabled = true;
        try { await testOfficeSmsConfiguration(); } catch (error) { showToast(error.message || "Unable to test the Arkesel connection."); } finally { testOfficeSmsSettingsButton.disabled = false; }
    });
    disconnectOfficeSmsSettingsButton?.addEventListener("click", async () => {
        disconnectOfficeSmsSettingsButton.disabled = true;
        try { await disconnectOfficeSmsConfiguration(); } catch (error) { showToast(error.message || "Unable to disconnect SMS."); } finally { disconnectOfficeSmsSettingsButton.disabled = false; }
    });
    officeSmsOfficeSelect?.addEventListener("change", () => {
        if (officeSmsOfficeSelect.value) localStorage.setItem("recordSmsOfficeId", officeSmsOfficeSelect.value);
        else localStorage.removeItem("recordSmsOfficeId");
        loadOfficeSmsSettings();
    });

    if (logoutButton) {
        logoutButton.addEventListener("click", () => {
            localStorage.removeItem("token");
            localStorage.removeItem("user");
            window.location.href = "index.html";
        });
    }

    logoutAllDevicesButton?.addEventListener("click", revokeAllOtherSessions);
    mySessionsList?.addEventListener("click", event => {
        const button = event.target.closest("[data-session-id]");
        if (button) revokeMySession(button.dataset.sessionId);
    });

    if (themeGrid) {
        themeGrid.addEventListener("change", event => {
            const input = event.target.closest('input[name="theme"]');
            if (!input) {
                return;
            }

            state.appearance.theme = input.value;
            syncThemeCards();
            applyTheme(state.appearance.theme);
        });
    }

    if (accentSwatches) {
        accentSwatches.addEventListener("change", event => {
            const input = event.target.closest('input[name="accent"]');
            if (!input) {
                return;
            }

            state.appearance.accent = normalizeHex(input.value);
            syncAccentSwatches();
            applyAccent(state.appearance.accent);
        });
    }

    [compactModeInput, showAvatarsInput, showStatusColorsInput, enableAnimationsInput].forEach(input => {
        if (!input) {
            return;
        }

        input.addEventListener("change", () => {
            state.appearance.compactMode = compactModeInput.checked;
            state.appearance.showAvatars = showAvatarsInput.checked;
            state.appearance.showStatusColors = showStatusColorsInput.checked;
            state.appearance.enableAnimations = enableAnimationsInput.checked;
            applyPageClasses();
        });
    });

    const handleSystemThemeChange = () => {
        if (state.appearance.theme === "system") {
            applyTheme("system");
        }
    };

    if (typeof systemThemeQuery.addEventListener === "function") {
        systemThemeQuery.addEventListener("change", handleSystemThemeChange);
    } else if (typeof systemThemeQuery.addListener === "function") {
        systemThemeQuery.addListener(handleSystemThemeChange);
    }
}

state = loadSettings();

state.appearance.theme = ["light", "dark", "system"].includes(state.appearance.theme)
    ? state.appearance.theme
    : DEFAULT_SETTINGS.appearance.theme;
state.appearance.accent = normalizeHex(state.appearance.accent);
state.appearance.compactMode = toBoolean(state.appearance.compactMode, DEFAULT_SETTINGS.appearance.compactMode);
state.appearance.showAvatars = toBoolean(state.appearance.showAvatars, DEFAULT_SETTINGS.appearance.showAvatars);
state.appearance.showStatusColors = toBoolean(state.appearance.showStatusColors, DEFAULT_SETTINGS.appearance.showStatusColors);
state.appearance.enableAnimations = toBoolean(state.appearance.enableAnimations, DEFAULT_SETTINGS.appearance.enableAnimations);

if (token) {
    document.title = "RecorDs - Settings";

    fillMissingProfileData({
        name: "",
        email: "",
        role: ""
    });

    renderSettings();
    bindEvents();

    loadAuthenticatedUser().then(() => {
        // Reload after authentication confirms the current per-user settings key.
        state = loadSettings();
        fillMissingProfileData(readStoredUser() || {});
        renderSettings();
        loadMySessions();
        const normalizedRole = String(currentUserRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
        if (normalizedRole === "system_super_admin") {
            loadOfficeSmsOffices()
                .then(loadOfficeSmsSettings)
                .catch(error => {
                    if (officeSmsSettingsStatus) officeSmsSettingsStatus.textContent = error.message || "Unable to load offices.";
                });
        } else {
            loadOfficeSmsSettings();
        }
        startOfficeSmsSettingsRefresh();
    });
}
