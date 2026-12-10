import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── Load local .env file automatically (never overwrites existing env vars) ─
const LOADED_ENV_FILES = [];
(function loadLocalEnvFile() {
    const candidates = Array.from(
        new Set([path.join(__dirname, ".env"), path.resolve(process.cwd(), ".env")])
    );
    for (const envPath of candidates) {
        if (!fs.existsSync(envPath)) continue;
        try {
            const raw = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
            const lines = raw.split(/\r?\n/);
            for (const rawLine of lines) {
                const line = rawLine.trim().replace(/^export\s+/, "");
                if (!line || line.startsWith("#")) continue;
                const eqIdx = line.indexOf("=");
                if (eqIdx <= 0) continue;
                const key = line.slice(0, eqIdx).trim();
                if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
                if (process.env[key] !== undefined && process.env[key] !== "") continue;
                let val = line.slice(eqIdx + 1).trim();
                const isQuoted =
                    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
                    (val.startsWith("'") && val.endsWith("'") && val.length >= 2);
                if (isQuoted) {
                    val = val.slice(1, -1);
                } else {
                    val = val.replace(/\s+#.*$/, "").trim();
                }
                process.env[key] = val;
            }
            LOADED_ENV_FILES.push(path.basename(envPath));
        } catch {
            // Ignore unreadable .env file
        }
    }
})();

// ─── Server Configuration & Feature Toggles ──────────────────────────────────
// Flip these defaults directly in code OR override via environment variables (.env)
const DEFAULT_DISABLE_FRONTEND_UI = false; // Set true to disable all frontend UI (API-only mode)
const DEFAULT_ALLOW_MOBILE_SCANNER_ONLY = false; // If UI is disabled, allow signed mobile-only scanner URLs

function parseEnvBool(rawValue, defaultValue) {
    if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
        return defaultValue;
    }
    const normalized = String(rawValue).trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

const PORT = Number(process.env.PORT) || 3001;
const HOST = "0.0.0.0";
const IS_PRODUCTION = String(process.env.NODE_ENV || "").trim().toLowerCase() === "production";
const DISABLE_FRONTEND_UI = parseEnvBool(process.env.DISABLE_FRONTEND_UI, DEFAULT_DISABLE_FRONTEND_UI);
const ALLOW_MOBILE_SCANNER_ONLY = parseEnvBool(
    process.env.ALLOW_MOBILE_SCANNER_ONLY,
    DEFAULT_ALLOW_MOBILE_SCANNER_ONLY
);

// API Key Authentication:
// - In production (NODE_ENV=production): ALWAYS mandatory (fail-closed if API_KEY is unset).
// - In testing/development: optional when API_KEY is unset; enforced if API_KEY is set
//   (unless REQUIRE_API_KEY=false) or if REQUIRE_API_KEY=true.
const CONFIGURED_API_KEY = String(process.env.API_KEY || "").trim();
const REQUIRE_API_KEY = IS_PRODUCTION
    ? true
    : parseEnvBool(process.env.REQUIRE_API_KEY, Boolean(CONFIGURED_API_KEY));

// HMAC key for short-lived desk-scoped tokens (lets phones & browser SSE
// authenticate to a single session without ever exposing the master API_KEY to clients).
// When API_KEY is set, deriving via HMAC ensures PM2 cluster workers share the same key.
const SESSION_SIGNING_SECRET =
    String(process.env.SESSION_SIGNING_SECRET || "").trim() ||
    (CONFIGURED_API_KEY
        ? crypto.createHmac("sha256", CONFIGURED_API_KEY).update("aadhaar-intake-session-signing-v1").digest("hex")
        : crypto.randomBytes(32).toString("hex"));

const SYNC_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_ACTIVE_DESKS = 500;

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// ─── Timing-Safe API Key & Desk-Scoped Session Token Helpers ─────────────────
function timingSafeEqualString(a, b) {
    const hashA = crypto.createHash("sha256").update(String(a)).digest();
    const hashB = crypto.createHash("sha256").update(String(b)).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

function extractApiKeyFromRequest(req) {
    const headerKey = req.headers["x-api-key"];
    if (typeof headerKey === "string" && headerKey.trim()) {
        return headerKey.trim();
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        if (match && match[1].trim()) {
            return match[1].trim();
        }
    }
    return "";
}

function createDeskSessionToken(deskId, ttlMs = SYNC_TTL_MS) {
    const expiresAt = Date.now() + ttlMs;
    const payload = `${deskId}.${expiresAt}`;
    const sig = crypto.createHmac("sha256", SESSION_SIGNING_SECRET).update(payload).digest("base64url");
    return `${Buffer.from(payload, "utf8").toString("base64url")}.${sig}`;
}

function verifyDeskSessionToken(token, expectedDeskId = null) {
    if (!token || typeof token !== "string") return null;
    const parts = token.trim().split(".");
    if (parts.length !== 2) return null;

    try {
        const payload = Buffer.from(parts[0], "base64url").toString("utf8");
        const expectedSig = crypto.createHmac("sha256", SESSION_SIGNING_SECRET).update(payload).digest("base64url");
        if (!timingSafeEqualString(parts[1], expectedSig)) return null;

        const sepIdx = payload.lastIndexOf(".");
        if (sepIdx <= 0) return null;
        const deskId = payload.slice(0, sepIdx);
        const expiresAt = Number(payload.slice(sepIdx + 1));
        if (!deskId || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
        if (expectedDeskId && deskId !== expectedDeskId) return null;

        return { deskId, expiresAt };
    } catch {
        return null;
    }
}

function extractSessionTokenFromRequest(req) {
    const headerToken = req.headers["x-session-token"];
    if (typeof headerToken === "string" && headerToken.trim()) {
        return headerToken.trim();
    }
    if (req.body && typeof req.body === "object" && typeof req.body.session_token === "string") {
        return req.body.session_token.trim();
    }
    if (typeof req.query.token === "string" && req.query.token.trim()) {
        return req.query.token.trim();
    }
    return "";
}

/**
 * Middleware factory for protecting `/api/*` endpoints.
 * - `allowDeskToken`: permits a valid short-lived desk-scoped HMAC token (for phone check-in,
 *   pairing QR image, and browser SSE) so external ERPs never expose their master API_KEY to clients.
 */
function requireApiAuth({ allowDeskToken = false, resolveDeskId = null } = {}) {
    return (req, res, next) => {
        if (!REQUIRE_API_KEY) {
            // Optional mode (testing/development): if a key is configured AND caller sends one, validate it
            const provided = extractApiKeyFromRequest(req);
            if (provided && CONFIGURED_API_KEY && !timingSafeEqualString(provided, CONFIGURED_API_KEY)) {
                return res.status(401).json({ error: "Invalid API key." });
            }
            return next();
        }

        // Fail-closed in production (or when REQUIRE_API_KEY=true) if API_KEY is not configured
        if (!CONFIGURED_API_KEY) {
            return res.status(503).json({
                error: "API authentication is required in this environment, but API_KEY is not configured on the server.",
            });
        }

        // 1. Master API Key via X-API-Key or Authorization: Bearer
        const providedKey = extractApiKeyFromRequest(req);
        if (providedKey && timingSafeEqualString(providedKey, CONFIGURED_API_KEY)) {
            req.authMethod = "api_key";
            return next();
        }

        // 2. Scoped Desk Session Token (only on endpoints that explicitly allow it)
        if (allowDeskToken) {
            const sessionToken = extractSessionTokenFromRequest(req);
            const targetDesk = typeof resolveDeskId === "function" ? resolveDeskId(req) : null;
            if (typeof resolveDeskId !== "function" || targetDesk) {
                const verified = verifyDeskSessionToken(sessionToken, targetDesk);
                if (verified) {
                    req.authMethod = "desk_token";
                    req.verifiedDeskId = verified.deskId;
                    return next();
                }
            }
        }

        return res.status(401).json({
            error: "Unauthorized. Provide a valid X-API-Key or Authorization: Bearer <API_KEY> header.",
        });
    };
}

// ─── CORS for External PHP / Node.js ERP Applications on /api/* ──────────────
// Security rule: Never allow wildcard "*" CORS when API key auth is enforced.
const EXPLICIT_ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && s !== "*");
const HAS_WILDCARD_CONFIG = String(process.env.ALLOWED_ORIGINS || "").trim() === "*";

app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
        if (EXPLICIT_ALLOWED_ORIGINS.includes(origin)) {
            res.setHeader("Access-Control-Allow-Origin", origin);
            res.setHeader("Vary", "Origin");
        } else if (!REQUIRE_API_KEY && (EXPLICIT_ALLOWED_ORIGINS.length === 0 || HAS_WILDCARD_CONFIG)) {
            // Open testing CORS when API key enforcement is off and no explicit allowlist is set
            res.setHeader("Access-Control-Allow-Origin", "*");
        }
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Accept, Authorization, X-API-Key, X-Session-Token, X-Requested-With"
    );

    if (req.method === "OPTIONS") {
        return res.status(204).end();
    }
    return next();
});

// ─── In-Memory Staging Table & Real-Time SSE Subscribers ─────────────────────
/** @type {Map<string, { data: Record<string, any>, expiresAt: number }>} */
const stagingStore = new Map();
/** @type {Map<string, Set<import("express").Response>>} */
const sseSubscribers = new Map();

function escapeHtml(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function safeJsonForScript(value) {
    return JSON.stringify(value).replace(/</g, "\\u003c");
}

function sanitizeDeskId(rawId) {
    const clean = String(rawId ?? "").trim().replace(/[^a-zA-Z0-9_\-]/g, "");
    if (!clean || clean.length < 1 || clean.length > 64) {
        throw new Error("Invalid desk_id / room token (use 1–64 alphanumeric, dash, or underscore characters).");
    }
    return clean;
}

function normalizeAadhaarDob(dob) {
    if (!dob || typeof dob !== "string") return dob ?? null;
    const clean = dob.trim();
    if (!clean) return null;

    const dmy = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (dmy) {
        return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
    }

    const ymd = clean.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (ymd) {
        return `${ymd[1]}-${ymd[2].padStart(2, "0")}-${ymd[3].padStart(2, "0")}`;
    }

    if (/^\d{4}$/.test(clean)) {
        return `${clean}-01-01`;
    }

    return clean;
}

function purgeExpiredStaging() {
    const now = Date.now();
    for (const [key, entry] of stagingStore.entries()) {
        if (entry.expiresAt <= now) {
            stagingStore.delete(key);
        }
    }
    while (stagingStore.size > MAX_ACTIVE_DESKS) {
        const oldestKey = stagingStore.keys().next().value;
        if (!oldestKey) break;
        stagingStore.delete(oldestKey);
    }
}

function broadcastToDesk(deskId, payload) {
    const subs = sseSubscribers.get(deskId);
    if (!subs || subs.size === 0) return;
    const eventPayload = `event: checkin\ndata: ${JSON.stringify({ desk_id: deskId, data: payload })}\n\n`;
    for (const res of subs) {
        try {
            res.write(eventPayload);
        } catch {
            subs.delete(res);
        }
    }
}

function stagePatientCheckin(rawDeskId, rawPayload) {
    try {
        const deskId = sanitizeDeskId(rawDeskId);

        let data = rawPayload;
        if (typeof data === "string") {
            data = JSON.parse(data);
        }
        if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0) {
            return {
                success: false,
                error: "Malformed or empty JSON payload received.",
            };
        }

        const normalized = { ...data, desk_id: deskId };
        if (normalized.dob) {
            normalized.dob_raw = normalized.dob_raw || normalized.dob;
            normalized.dob = normalizeAadhaarDob(normalized.dob);
        }
        if (normalized.personal && typeof normalized.personal === "object" && normalized.personal.dob) {
            normalized.personal = {
                ...normalized.personal,
                dob_raw: normalized.personal.dob_raw || normalized.personal.dob,
                dob: normalizeAadhaarDob(normalized.personal.dob),
            };
        }

        const syncedAt = new Date().toISOString();
        normalized._synced_at = syncedAt;
        normalized._session_id = deskId;

        purgeExpiredStaging();
        stagingStore.set(deskId, {
            data: normalized,
            expiresAt: Date.now() + SYNC_TTL_MS,
        });

        broadcastToDesk(deskId, normalized);

        return {
            success: true,
            message: `Patient Aadhaar data staged for desk ${deskId}.`,
            desk_id: deskId,
            room: deskId,
            received_at: syncedAt,
        };
    } catch (err) {
        return {
            success: false,
            error: err instanceof Error ? err.message : "Failed to stage patient check-in.",
        };
    }
}

function consumeStagedCheckin(rawDeskId, { peek = false } = {}) {
    try {
        const deskId = sanitizeDeskId(rawDeskId);
        const entry = stagingStore.get(deskId);
        if (!entry) return null;

        if (entry.expiresAt <= Date.now()) {
            stagingStore.delete(deskId);
            return null;
        }

        if (!peek) {
            stagingStore.delete(deskId);
        }
        return entry.data;
    } catch {
        return null;
    }
}

const CONFIGURED_PUBLIC_BASE_URL = (() => {
    const raw = String(process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
    if (!raw) return "";
    try {
        const parsed = new URL(raw);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            return `${parsed.protocol}//${parsed.host}`;
        }
    } catch {
        // Ignore malformed PUBLIC_BASE_URL
    }
    return "";
})();

function isLocalOrIpHost(hostHeader) {
    const clean = String(hostHeader || "").trim().toLowerCase();
    // Strip port from IPv4/hostname or bracketed IPv6
    const hostname = clean.startsWith("[")
        ? clean.slice(1, clean.indexOf("]") > 0 ? clean.indexOf("]") : clean.length)
        : clean.split(":")[0];
    if (!hostname || hostname === "localhost" || hostname === "::1" || hostname.endsWith(".localhost")) {
        return true;
    }
    // IPv4 literal (e.g., 127.0.0.1, 192.168.1.5, 10.0.0.2)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
        return true;
    }
    return false;
}

function getBaseOrigin(req) {
    if (CONFIGURED_PUBLIC_BASE_URL) {
        return CONFIGURED_PUBLIC_BASE_URL;
    }

    const rawHost = String(req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`)
        .split(",")[0]
        .trim();

    const protoHeader = req.headers["x-forwarded-proto"];
    const forwardedHeader = String(req.headers.forwarded || "");
    const forwardedProtoMatch = forwardedHeader.match(/proto=(https?)/i);

    let protocol = "";
    if (typeof protoHeader === "string" && protoHeader.trim()) {
        protocol = protoHeader.split(",")[0].trim().toLowerCase();
    } else if (forwardedProtoMatch) {
        protocol = forwardedProtoMatch[1].toLowerCase();
    } else if (
        String(req.headers["x-forwarded-ssl"] || "").toLowerCase() === "on" ||
        String(req.headers["front-end-https"] || "").toLowerCase() === "on"
    ) {
        protocol = "https";
    } else {
        // Check same-host Origin / Referer (browsers always send https:// when page is loaded over HTTPS)
        for (const hdr of [req.headers.origin, req.headers.referer]) {
            if (typeof hdr !== "string" || !hdr.trim()) continue;
            try {
                const u = new URL(hdr);
                if (u.host.toLowerCase() === rawHost.toLowerCase() && (u.protocol === "https:" || u.protocol === "http:")) {
                    protocol = u.protocol.replace(":", "");
                    break;
                }
            } catch {
                // Ignore invalid header URL
            }
        }
    }

    if (protocol !== "https" && protocol !== "http") {
        // Mobile camera access (getUserMedia) requires HTTPS on all non-local domains;
        // default to https:// for public domains even if a reverse proxy omits X-Forwarded-Proto.
        protocol = isLocalOrIpHost(rawHost) ? req.protocol || "http" : "https";
    } else if (protocol === "http" && !isLocalOrIpHost(rawHost) && !protoHeader && !forwardedProtoMatch) {
        protocol = "https";
    }

    return `${protocol}://${rawHost}`;
}

function generateRandomSessionId() {
    return String(crypto.randomInt(1000000000, 10000000000));
}

// ─── API Route: Health & Service Mode Inspection ─────────────────────────────
app.get("/api/health", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json({
        status: "ok",
        mode: DISABLE_FRONTEND_UI ? "api-only" : "full",
        ui_enabled: !DISABLE_FRONTEND_UI,
        mobile_scanner_only: DISABLE_FRONTEND_UI && ALLOW_MOBILE_SCANNER_ONLY,
        api_key_required: REQUIRE_API_KEY,
        api_key_configured: Boolean(CONFIGURED_API_KEY),
        environment: IS_PRODUCTION ? "production" : "development",
    });
});

const QR_RENDER_OPTIONS = {
    width: 260,
    margin: 2,
    errorCorrectionLevel: "M",
    color: { dark: "#0F1D2C", light: "#FFFFFF" },
};

async function renderQrDataUrl(text) {
    try {
        return await QRCode.toDataURL(text, QR_RENDER_OPTIONS);
    } catch {
        return null;
    }
}

// ─── API Route: Session Descriptor for External PHP / Node.js ERPs ───────────
// GET /api/session (auto-generates a unique random 10-digit numeric session_id per request;
// optionally pass ?session_id= or ?desk= to use a custom ID)
app.get("/api/session", requireApiAuth({ allowDeskToken: false }), async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    const rawId = String(req.query.session_id || req.query.desk || req.query.desk_id || "").trim();
    let sessionId;
    try {
        sessionId = rawId ? sanitizeDeskId(rawId) : generateRandomSessionId();
    } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : "Invalid session_id" });
    }

    const origin = getBaseOrigin(req);
    const sessionToken = createDeskSessionToken(sessionId, SYNC_TTL_MS);
    const tokenParam = `&token=${encodeURIComponent(sessionToken)}`;

    const mobileUrl = `${origin}/?desk=${encodeURIComponent(sessionId)}&mode=mobile${tokenParam}`;
    const mobileAutosendUrl = `${origin}/?desk=${encodeURIComponent(sessionId)}&mode=mobile&autosend=1${tokenParam}`;
    const [qrDataUrl, qrAutosendDataUrl] = await Promise.all([
        renderQrDataUrl(mobileUrl),
        renderQrDataUrl(mobileAutosendUrl),
    ]);

    return res.json({
        session_id: sessionId,
        desk_id: sessionId,
        session_token: sessionToken,
        mobile_url: mobileUrl,
        mobile_autosend_url: mobileAutosendUrl,
        qr_url: `${origin}/api/qr?text=${encodeURIComponent(mobileUrl)}${tokenParam}`,
        qr_autosend_url: `${origin}/api/qr?text=${encodeURIComponent(mobileAutosendUrl)}${tokenParam}`,
        qr_data_url: qrDataUrl,
        qr_autosend_data_url: qrAutosendDataUrl,
        poll_url: `${origin}/api/patient-checkin?desk=${encodeURIComponent(sessionId)}`,
        stream_url: `${origin}/api/patient-checkin/stream?desk=${encodeURIComponent(sessionId)}${tokenParam}`,
        ttl_seconds: Math.round(SYNC_TTL_MS / 1000),
    });
});

// ─── API Route: QR Code PNG Generator for Mobile Pairing ─────────────────────
app.get(
    "/api/qr",
    requireApiAuth({ allowDeskToken: true }),
    async (req, res) => {
        const text = String(req.query.text || "").trim();
        if (!text || text.length > 512) {
            return res.status(400).json({ error: "Invalid QR text parameter (must be 1–512 chars)." });
        }

        try {
            const pngBuffer = await QRCode.toBuffer(text, {
                type: "png",
                ...QR_RENDER_OPTIONS,
            });
            res.setHeader("Content-Type", "image/png");
            res.setHeader("Cache-Control", "no-store");
            return res.send(pngBuffer);
        } catch {
            return res.status(500).json({ error: "Failed to generate QR code." });
        }
    }
);

// ─── API Route: ERP Patient Check-In Staging Endpoint ────────────────────────
// POST /api/patient-checkin  — receives decoded Aadhaar JSON from mobile scanner or ERP
// GET  /api/patient-checkin?desk=OPD1 — polls staged payload for desk auto-fill
function resolveCheckinDeskId(req) {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const raw = String(
        req.query.session_id ||
            req.query.desk ||
            req.query.desk_id ||
            req.query.room ||
            body.session_id ||
            body.desk_id ||
            body.desk ||
            body.room ||
            ""
    );
    try {
        return raw ? sanitizeDeskId(raw) : null;
    } catch {
        return null;
    }
}

app.post(
    "/api/patient-checkin",
    requireApiAuth({ allowDeskToken: true, resolveDeskId: resolveCheckinDeskId }),
    (req, res) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");

        const body = req.body && typeof req.body === "object" ? req.body : {};
        const deskId = String(
            req.query.session_id ||
                req.query.desk ||
                req.query.desk_id ||
                body.session_id ||
                body.desk_id ||
                body.desk ||
                body.room ||
                ""
        );
        const payload = body.data ?? body.payload ?? body;

        if (!deskId) {
            return res.status(400).json({
                success: false,
                error: "Missing required parameter: session_id (or desk_id).",
            });
        }

        const result = stagePatientCheckin(deskId, payload);
        return res.status(result.success ? 200 : 422).json(result);
    }
);

app.get(
    "/api/patient-checkin",
    requireApiAuth({ allowDeskToken: true, resolveDeskId: resolveCheckinDeskId }),
    (req, res) => {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");

        const deskId = String(req.query.session_id || req.query.desk || req.query.desk_id || req.query.room || "");
        if (!deskId) {
            return res.status(400).json({ status: "error", message: "Missing required parameter: session_id (or desk)" });
        }

        const peek = req.query.peek === "1" || req.query.peek === "true";
        const payload = consumeStagedCheckin(deskId, { peek });

        if (payload !== null) {
            return res.json({
                status: "ready",
                session_id: deskId,
                desk_id: deskId,
                message: "Patient Aadhaar record ready for ERP auto-fill.",
                data: payload,
            });
        }

        return res.json({
            status: "waiting",
            session_id: deskId,
            desk_id: deskId,
            message: `Listening on session ${deskId} for mobile scan...`,
        });
    }
);

// Server-Sent Events stream for instant desktop/ERP updates
app.get(
    "/api/patient-checkin/stream",
    requireApiAuth({ allowDeskToken: true, resolveDeskId: resolveCheckinDeskId }),
    (req, res) => {
        const rawDesk = String(req.query.session_id || req.query.desk || req.query.desk_id || req.query.room || "");
        let deskId;
        try {
            deskId = sanitizeDeskId(rawDesk);
        } catch (err) {
            return res.status(400).json({ error: err.message });
        }

        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.flushHeaders?.();

        if (!sseSubscribers.has(deskId)) {
            sseSubscribers.set(deskId, new Set());
        }
        sseSubscribers.get(deskId).add(res);

        res.write(`event: connected\ndata: ${JSON.stringify({ desk_id: deskId })}\n\n`);

        const keepAlive = setInterval(() => {
            try {
                res.write(": ping\n\n");
            } catch {
                clearInterval(keepAlive);
            }
        }, 20000);

        req.on("close", () => {
            clearInterval(keepAlive);
            const subs = sseSubscribers.get(deskId);
            if (subs) {
                subs.delete(res);
                if (subs.size === 0) sseSubscribers.delete(deskId);
            }
        });
    }
);

// ─── Frontend UI Toggle Gate (API-Only Mode) ─────────────────────────────────
// When DISABLE_FRONTEND_UI=true, disable all web UI routes and return JSON at "/".
// If ALLOW_MOBILE_SCANNER_ONLY=true, only signed mobile camera scanner requests
// (/?desk=...&mode=mobile) and its static scanner assets remain reachable.
const MOBILE_ASSET_PREFIXES = ["/css/", "/script/", "/images/", "/vendor/"];

app.use((req, res, next) => {
    if (!DISABLE_FRONTEND_UI) {
        return next();
    }

    if (req.path.startsWith("/api/")) {
        return next();
    }

    if (ALLOW_MOBILE_SCANNER_ONLY) {
        const isMobileRoot = req.path === "/" && req.query.mode === "mobile";
        const isAsset = MOBILE_ASSET_PREFIXES.some((prefix) => req.path.startsWith(prefix));
        if (isAsset) {
            return next();
        }
        if (isMobileRoot) {
            if (REQUIRE_API_KEY) {
                const desk = resolveCheckinDeskId(req);
                const verified = verifyDeskSessionToken(extractSessionTokenFromRequest(req), desk);
                if (!verified) {
                    return res.status(401).json({ error: "Valid session token required to open mobile scanner." });
                }
            }
            return next();
        }
    }

    if (req.path === "/") {
        res.setHeader("Cache-Control", "no-store");
        return res.json({
            service: "aadhaar-intake-api",
            mode: "api-only",
            ui_enabled: false,
            api_key_required: REQUIRE_API_KEY,
            endpoints: [
                "GET /api/health",
                "GET /api/session?desk=<DESK_ID>",
                "GET /api/qr?text=<URL>",
                "POST /api/patient-checkin",
                "GET /api/patient-checkin?desk=<DESK_ID>",
                "GET /api/patient-checkin/stream?desk=<DESK_ID>",
            ],
        });
    }

    return res.status(404).json({
        error: "Frontend UI is disabled (server is running in API-only mode).",
    });
});

// ─── Serve Local Vendor Libraries (WASM, html5-qrcode, pako) ─────────────────
app.use(
    "/vendor/zxing-wasm",
    express.static(path.join(__dirname, "node_modules", "zxing-wasm", "dist"), {
        setHeaders(res, filePath) {
            if (filePath.endsWith(".wasm")) {
                res.setHeader("Content-Type", "application/wasm");
            }
            res.setHeader("Cache-Control", "public, max-age=86400");
        },
    })
);

app.use(
    "/vendor/html5-qrcode",
    express.static(path.join(__dirname, "node_modules", "html5-qrcode"), {
        maxAge: "1d",
    })
);

app.use(
    "/vendor/pako",
    express.static(path.join(__dirname, "node_modules", "pako", "dist", "browser"), {
        setHeaders(res, filePath) {
            if (filePath.endsWith(".mjs")) {
                res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            }
            res.setHeader("Cache-Control", "public, max-age=86400");
        },
    })
);

// ─── Route: Built-In UI Session Bootstrap (disabled in API-only mode) ────────
// Mints a short-lived, desk-scoped HMAC session token for the built-in desktop
// web UI so QR image, SSE, and polling work when API_KEY is enforced in production
// without ever exposing the master API_KEY to the browser.
app.get("/ui-session", async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    if (REQUIRE_API_KEY && !CONFIGURED_API_KEY) {
        return res.status(503).json({
            error: "Server is running in production mode without API_KEY configured. Set API_KEY in .env (or set NODE_ENV=development for testing) and restart.",
        });
    }

    const rawId = String(req.query.session_id || req.query.desk || "").trim();
    let sessionId;
    try {
        sessionId = rawId ? sanitizeDeskId(rawId) : generateRandomSessionId();
    } catch (err) {
        return res.status(400).json({ error: err instanceof Error ? err.message : "Invalid session_id" });
    }

    const autosend = req.query.autosend === "1" || req.query.autosend === "true";
    const origin = getBaseOrigin(req);
    const sessionToken = createDeskSessionToken(sessionId, SYNC_TTL_MS);
    const tokenParam = `&token=${encodeURIComponent(sessionToken)}`;
    const autosendParam = autosend ? "&autosend=1" : "";

    const mobileUrl = `${origin}/?desk=${encodeURIComponent(sessionId)}&mode=mobile${autosendParam}${tokenParam}`;
    const qrDataUrl = await renderQrDataUrl(mobileUrl);

    return res.json({
        session_id: sessionId,
        desk_id: sessionId,
        session_token: sessionToken,
        mobile_url: mobileUrl,
        qr_url: `/api/qr?text=${encodeURIComponent(mobileUrl)}${tokenParam}`,
        qr_data_url: qrDataUrl,
        stream_url: `/api/patient-checkin/stream?desk=${encodeURIComponent(sessionId)}${tokenParam}`,
        ttl_seconds: Math.round(SYNC_TTL_MS / 1000),
    });
});

// ─── Route: Mobile Scanner Shortcut ──────────────────────────────────────────
app.get("/mobile", (req, res) => {
    const raw = String(req.query.session_id || req.query.desk || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "");
    const sessionId = raw || generateRandomSessionId();
    return res.redirect(`/?desk=${encodeURIComponent(sessionId)}&mode=mobile`);
});

// ─── Route: Demo ERP Registration Screen (tests POST /api/patient-checkin) ───
async function renderDemoRegistrationPage(req, res) {
    let savedAlertHtml = "";
    if (req.method === "POST") {
        const patientName = escapeHtml(req.body?.patient_name || "");
        const patientDob = escapeHtml(req.body?.patient_dob || "");
        const aadhaarNo = escapeHtml(req.body?.patient_aadhaar || "");
        const photoLength = String(req.body?.photo_base64 || "").length;

        savedAlertHtml = `
        <div class="alert-banner alert-ok" role="status">
            Registered <strong>${patientName}</strong> · DOB ${patientDob} · Aadhaar ${aadhaarNo} · Photo ${photoLength} bytes
        </div>`;
    }

    const rawDesk = String(req.query.session_id || req.query.desk || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "");
    const deskId = rawDesk || generateRandomSessionId();
    const origin = getBaseOrigin(req);
    const sessionToken = createDeskSessionToken(deskId, SYNC_TTL_MS);
    const tokenParam = `&token=${encodeURIComponent(sessionToken)}`;
    const mobileScannerUrl = `${origin}/?desk=${encodeURIComponent(deskId)}&mode=mobile&autosend=1${tokenParam}`;
    const qrImgUrl =
        (await renderQrDataUrl(mobileScannerUrl)) ||
        `/api/qr?text=${encodeURIComponent(mobileScannerUrl)}${tokenParam}`;

    res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Registration Desk ${escapeHtml(deskId)} — Aadhaar Intake</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@500;600&family=Plus+Jakarta+Sans:wght@600;700;800&display=swap" rel="stylesheet">
    <style>
        :root {
            --bg: #F3F6F9; --surface: #FFFFFF; --border: #DCE4EC; --ink: #0F1D2C;
            --muted: #526477; --accent: #0B6E6E; --accent-hover: #085555;
            --accent-soft: #E8F4F4; --ok: #15803D; --ok-soft: #ECFDF3;
        }
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: "DM Sans", system-ui, sans-serif; background: var(--bg); color: var(--ink); min-height: 100vh; }
        header { background: var(--surface); border-bottom: 1px solid var(--border); height: 60px; padding: 0 24px; display: flex; align-items: center; justify-content: space-between; gap: 24px; }
        .brand { display: flex; align-items: center; gap: 10px; font-family: "Plus Jakarta Sans", sans-serif; font-weight: 800; font-size: 16px; color: var(--ink); text-decoration: none; white-space: nowrap; }
        .nav-meta { font-size: 13px; color: var(--muted); white-space: nowrap; }
        .nav-meta strong { font-family: "JetBrains Mono", monospace; color: var(--ink); }
        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 9px 16px; border-radius: 8px; font-family: inherit; font-size: 13.5px; font-weight: 600; cursor: pointer; text-decoration: none; border: 1px solid var(--border); background: var(--surface); color: var(--ink); transition: background 0.15s, border-color 0.15s; white-space: nowrap; }
        .btn:hover { background: #F8FAFC; border-color: #BCC9D6; }
        .btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
        .btn-primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
        main { max-width: 1120px; margin: 0 auto; padding: 28px 24px 48px; }
        .alert-banner { margin-bottom: 20px; padding: 12px 16px; border-radius: 10px; font-size: 14px; border: 1px solid #B7E4C7; background: var(--ok-soft); color: var(--ok); }
        .grid { display: grid; grid-template-columns: 1.35fr 0.85fr; gap: 24px; align-items: start; }
        @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
        .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 24px; }
        .panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; padding-bottom: 16px; margin-bottom: 20px; border-bottom: 1px solid var(--border); }
        .panel-head h1, .panel-head h2 { font-family: "Plus Jakarta Sans", sans-serif; font-size: 18px; font-weight: 700; }
        .sync-text { font-size: 13px; font-weight: 500; color: var(--muted); }
        .sync-text.synced { color: var(--ok); font-weight: 600; }
        .photo-strip { display: flex; align-items: center; gap: 16px; padding-bottom: 20px; margin-bottom: 20px; border-bottom: 1px solid var(--border); }
        .photo-strip img { width: 72px; height: 90px; border-radius: 8px; object-fit: cover; border: 1px solid var(--border); background: #EBF1F5; }
        .photo-strip h3 { font-family: "Plus Jakarta Sans", sans-serif; font-size: 14px; font-weight: 700; margin-bottom: 4px; }
        .photo-strip p { font-size: 13px; color: var(--muted); line-height: 1.45; }
        .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
        @media (max-width: 600px) { .form-grid { grid-template-columns: 1fr; } }
        .full { grid-column: 1 / -1; }
        label { display: block; font-size: 12.5px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
        input, select, textarea { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; font-family: inherit; font-size: 14px; color: var(--ink); background: var(--surface); }
        input:focus, select:focus, textarea:focus { outline: 2px solid rgba(11, 110, 110, 0.2); border-color: var(--accent); }
        .mono { font-family: "JetBrains Mono", monospace; font-variant-numeric: tabular-nums; }
        .form-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--border); }
        .qr-center { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 16px; }
        .qr-center p { font-size: 13.5px; color: var(--muted); line-height: 1.5; max-width: 300px; }
        .qr-frame { padding: 12px; border: 1px solid var(--border); border-radius: 12px; background: #fff; }
        .qr-frame img { display: block; width: 200px; height: 200px; image-rendering: pixelated; }
        .url-row { display: flex; width: 100%; gap: 8px; }
        .url-row input { font-size: 12px; color: var(--muted); }
        .log-line { width: 100%; text-align: left; font-size: 13px; color: var(--muted); padding-top: 14px; border-top: 1px solid var(--border); line-height: 1.5; }
        .log-line.synced { color: var(--ok); font-weight: 500; }
    </style>
</head>
<body>
<header>
    <a href="/?desk=${encodeURIComponent(deskId)}" class="brand">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0B6E6E" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 7V5a1 1 0 0 1 1-1h2"/><path d="M17 4h2a1 1 0 0 1 1 1v2"/><path d="M20 17v2a1 1 0 0 1-1 1h-2"/><path d="M7 20H5a1 1 0 0 1-1-1v-2"/><rect x="8" y="8" width="8" height="8" rx="1.5"/>
        </svg>
        <span>ERP Registration Desk</span>
    </a>
    <div class="nav-meta">Desk <strong>${escapeHtml(deskId)}</strong> · Auto-fill active</div>
    <a href="/?desk=${encodeURIComponent(deskId)}" class="btn">Back to Scanner</a>
</header>
<main>
    ${savedAlertHtml}
    <div class="grid">
        <section class="panel">
            <div class="panel-head">
                <h1>Patient Registration</h1>
                <span id="erp-sync-badge" class="sync-text">Waiting for phone scan on ${escapeHtml(deskId)}</span>
            </div>
            <form method="POST" action="" id="patient-registration-form">
                <div class="photo-strip">
                    <img id="patient_photo_preview" src="/images/default_user.svg" alt="Patient portrait">
                    <div>
                        <h3>Cardholder Photo</h3>
                        <p>Converted from embedded JPEG2000 to JPEG on the phone before transfer.</p>
                        <input type="hidden" id="patient_photo_base64" name="photo_base64">
                    </div>
                </div>
                <div class="form-grid">
                    <div class="full">
                        <label for="patient_name">Full Name</label>
                        <input type="text" id="patient_name" name="patient_name" required placeholder="Auto-filled on scan">
                    </div>
                    <div>
                        <label for="patient_dob">Date of Birth</label>
                        <input type="date" id="patient_dob" name="patient_dob" required>
                    </div>
                    <div>
                        <label for="patient_gender">Gender</label>
                        <select id="patient_gender" name="patient_gender" required>
                            <option value="">Select gender</option>
                            <option value="Male">Male</option>
                            <option value="Female">Female</option>
                            <option value="Other">Other</option>
                        </select>
                    </div>
                    <div>
                        <label for="patient_aadhaar">Masked Aadhaar</label>
                        <input type="text" class="mono" id="patient_aadhaar" name="patient_aadhaar" placeholder="XXXX XXXX 1234">
                    </div>
                    <div>
                        <label for="contact_no">Mobile Number</label>
                        <input type="text" class="mono" id="contact_no" name="contact_no" placeholder="Last 4 digits or 10-digit mobile">
                    </div>
                    <div class="full">
                        <label for="patient_address">Residential Address</label>
                        <textarea id="patient_address" name="patient_address" rows="3" placeholder="House, street, locality, district, state, PIN"></textarea>
                    </div>
                </div>
                <div class="form-actions">
                    <button type="reset" class="btn">Clear</button>
                    <button type="submit" name="submit_registration" class="btn btn-primary">Save Patient Record</button>
                </div>
            </form>
        </section>

        <aside class="panel">
            <div class="panel-head">
                <h2>Pair Mobile Phone</h2>
                <span class="sync-text mono">${escapeHtml(deskId)}</span>
            </div>
            <div class="qr-center">
                <p>Scan with your phone camera to open the Ultra-HD scanner with instant auto-send to this desk.</p>
                <div class="qr-frame">
                    <img src="${escapeHtml(qrImgUrl)}" alt="Mobile scanner pairing QR code" width="200" height="200">
                </div>
                <div class="url-row">
                    <input type="text" class="mono" id="demo-mobile-url" value="${escapeHtml(mobileScannerUrl)}" readonly>
                    <button class="btn" type="button" id="btn-copy-demo-url">Copy</button>
                </div>
                <div id="demo-sync-log" class="log-line">
                    Listening on <span class="mono">/api/patient-checkin/stream?desk=${escapeHtml(deskId)}</span>
                </div>
            </div>
        </aside>
    </div>
</main>
<script>
    const DESK_ID = ${safeJsonForScript(deskId)};
    const SESSION_TOKEN = ${safeJsonForScript(sessionToken)};
    const badge = document.getElementById("erp-sync-badge");
    const logEl = document.getElementById("demo-sync-log");

    function fillForm(data) {
        if (!data) return;
        const setVal = (id, val) => {
            const el = document.getElementById(id);
            if (el && val) el.value = val;
        };
        setVal("patient_name", data.name);
        setVal("patient_dob", data.dob);
        setVal("patient_gender", data.gender);
        setVal("patient_aadhaar", data.aadhaarNumber);
        if (data.mobileLast4) {
            const m = document.getElementById("contact_no");
            if (m) m.placeholder = "Registered mobile ends in " + data.mobileLast4;
        }
        setVal("patient_address", data.address?.full || "");
        const imgData = data.photo_jpeg_base64 || data.photoBase64;
        if (imgData && /^data:image\\/(jpeg|png);base64,/.test(imgData)) {
            document.getElementById("patient_photo_preview").src = imgData;
            document.getElementById("patient_photo_base64").value = imgData;
        }
        badge.className = "sync-text synced";
        badge.textContent = "Synced · " + (data.name || "Aadhaar Record");
        logEl.className = "log-line synced";
        logEl.textContent = "Filled " + (data.name || "record") + " (" + (data.qr_format || "secure-qr") + " via " + (data.scanner_engine || "scanner") + ").";
    }

    document.getElementById("btn-copy-demo-url")?.addEventListener("click", async () => {
        const input = document.getElementById("demo-mobile-url");
        try {
            await navigator.clipboard.writeText(input.value);
            document.getElementById("btn-copy-demo-url").textContent = "Copied";
            setTimeout(() => { document.getElementById("btn-copy-demo-url").textContent = "Copy"; }, 1600);
        } catch {}
    });

    if (typeof EventSource !== "undefined") {
        const es = new EventSource(
            "/api/patient-checkin/stream?desk=" + encodeURIComponent(DESK_ID) + "&token=" + encodeURIComponent(SESSION_TOKEN)
        );
        es.addEventListener("checkin", (evt) => {
            try {
                const parsed = JSON.parse(evt.data);
                if (parsed?.data) fillForm(parsed.data);
            } catch {}
        });
    }

    setInterval(async () => {
        try {
            const res = await fetch("/api/patient-checkin?desk=" + encodeURIComponent(DESK_ID), {
                headers: { "X-Session-Token": SESSION_TOKEN },
            });
            if (!res.ok) return;
            const json = await res.json();
            if (json.status === "ready" && json.data) {
                fillForm(json.data);
            }
        } catch {}
    }, 2500);
</script>
</body>
</html>`);
}

app.all("/demo", renderDemoRegistrationPage);

// ─── Protect server/config/doc files from direct static access ───────────────
const BLOCKED_FILES = new Set([
    "/server.js",
    "/package.json",
    "/package-lock.json",
    "/metadata.json",
    "/README.md",
    "/ERP_INTEGRATION.md",
]);
app.use((req, res, next) => {
    if (BLOCKED_FILES.has(req.path) || req.path.startsWith("/.")) {
        return res.status(404).send("Not Found");
    }
    return next();
});

// ─── Static Site Serving (index.html, css/, script/, images/) ────────────────
app.use(express.static(__dirname));

app.listen(PORT, HOST, () => {
    const modeLabel = DISABLE_FRONTEND_UI ? "API-ONLY" : "FULL UI + API";
    const envLabel = IS_PRODUCTION ? "production" : "development";
    const envFileLabel = LOADED_ENV_FILES.length > 0 ? "loaded" : "not found";
    const authLabel = REQUIRE_API_KEY
        ? CONFIGURED_API_KEY
            ? "MANDATORY (API_KEY configured)"
            : "MANDATORY (WARNING: API_KEY missing — failing closed with 503)"
        : "OPTIONAL (testing mode)";
    console.log(
        `Aadhaar Intake listening on http://${HOST}:${PORT} | Env: ${envLabel} (.env ${envFileLabel}) | Mode: ${modeLabel} | Auth: ${authLabel}`
    );
});
