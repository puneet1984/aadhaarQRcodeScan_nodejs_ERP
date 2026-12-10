/**
 * @file main.js
 * @description Application entry point for the Aadhaar Intake Scanner.
 *
 * Capabilities:
 * - Ultra-HD (4K / 1440p / 1080p) camera scanning with continuous autofocus,
 *   torch toggle, hardware/crop zoom, and centered guide-box cropping.
 * - Multi-engine QR pipeline: Sec-ant/zxing-wasm (primary, tryHarder) ->
 *   mebjas/html5-qrcode (fallback) -> jsQR (fallback), with Xerox boost.
 * - In-browser Aadhaar decoding: UIDAI Secure QR (pako + 0xFF fields + OpenJPEG
 *   JPEG2000-to-JPEG conversion) AND Legacy 2015–2018 XML QR fallback.
 * - Mobile camera pairing via QR code (`?desk=OPD1&mode=mobile&autosend=1`),
 *   real-time ERP desk check-in staging (`POST /api/patient-checkin` + SSE/polling),
 *   and interactive PHP / Node.js integration snippets.
 */

import { decodeAadhaarQR } from "./modules/aadhaar.js";
import { decodeJp2Image } from "./modules/jpeg_decoder.js";
import { createCameraController, handleFileUpload } from "./modules/camera.js";
import { setStatus } from "./utils/dom.js";
import { extractComment, formatAadhaarNumber, formatAadhaarJson } from "./utils/format.js";

const dom = {
    topbarNav: document.getElementById("topbar-nav"),
    headerErpDemo: document.getElementById("header-erp-demo"),
    mobileDeskLabel: document.getElementById("mobile-desk-label"),
    pageTitle: document.getElementById("page-title"),
    appbarSubtitle: document.getElementById("appbar-subtitle"),
    deskChip: document.getElementById("desk-chip"),
    workspaceGrid: document.getElementById("workspace-grid"),
    scannerSection: document.getElementById("scanner-section"),
    mobilePairSheet: document.getElementById("mobile-pair-sheet"),
    resultSection: document.getElementById("result-section"),
    placeholder: document.getElementById("placeholder"),
    video: document.getElementById("video"),
    html5QrRegion: document.getElementById("html5-qrcode-region"),
    canvas: document.getElementById("canvas"),
    fileInput: document.getElementById("file-input"),
    btnStart: document.getElementById("btn-start"),
    btnStartLabel: document.getElementById("btn-start-label"),
    btnSwitch: document.getElementById("btn-switch"),
    btnUpload: document.getElementById("btn-upload"),
    btnTorch: document.getElementById("btn-torch"),
    torchLabel: document.getElementById("torch-label"),
    cameraToolsBar: document.getElementById("camera-tools-bar"),
    btnDeepScan: document.getElementById("btn-deep-scan"),
    zoomSlider: document.getElementById("zoom-slider"),
    zoomValue: document.getElementById("zoom-value"),
    engineSelect: document.getElementById("engine-select"),
    btnTogglePair: document.getElementById("btn-toggle-pair"),
    mobilePairQr: document.getElementById("mobile-pair-qr"),
    deskIdInput: document.getElementById("desk-id-input"),
    chkAutosend: document.getElementById("chk-autosend"),
    btnApplyDesk: document.getElementById("btn-apply-desk"),
    btnNewSession: document.getElementById("btn-new-session"),
    btnCopyMobileLink: document.getElementById("btn-copy-mobile-link"),
    linkErpDemo: document.getElementById("link-erp-demo"),
    pairListenStatus: document.getElementById("pair-listen-status"),
    verifiedBadgeText: document.getElementById("verified-badge-text"),
    backToScanner: document.getElementById("back-to-scanner"),
    photo: document.getElementById("photo"),
    nameEnglish: document.getElementById("name-english"),
    dob: document.getElementById("dob"),
    gender: document.getElementById("gender"),
    frontNumber: document.getElementById("front-number"),
    addressEnglish: document.getElementById("address-english"),
    mobile: document.getElementById("mobile-number"),
    emailRow: document.getElementById("email-row"),
    emailAddress: document.getElementById("email-address"),
    referenceDate: document.getElementById("reference-date"),
    btnSendErp: document.getElementById("btn-send-erp"),
    sendDeskLabel: document.getElementById("send-desk-label"),
    erpSendStatus: document.getElementById("erp-send-status"),
    btnToggleJson: document.getElementById("btn-toggle-json"),
    btnCopyJson: document.getElementById("btn-copy-json"),
    jsonPreview: document.getElementById("decoded-json-preview"),
};

const defaultPhotoSrc = dom.photo ? dom.photo.src : "./images/default_user.svg";

function generateRandomSessionId() {
    if (typeof window !== "undefined" && window.crypto && typeof window.crypto.getRandomValues === "function") {
        const buf = new Uint32Array(2);
        window.crypto.getRandomValues(buf);
        // Combine into a uniform 10-digit number (1000000000 .. 9999999999)
        const combined = (buf[0] * 4294967296 + buf[1]) % 9000000000;
        return String(1000000000 + combined);
    }
    return String(Math.floor(1000000000 + Math.random() * 9000000000));
}

function sanitizeDeskId(raw) {
    const clean = String(raw || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "");
    return clean.slice(0, 32) || generateRandomSessionId();
}

// ─── Session Pairing & Runtime State ─────────────────────────────────────────
const initialParams = new URLSearchParams(window.location.search);
let currentDeskId = sanitizeDeskId(
    initialParams.get("session_id") || initialParams.get("desk") || initialParams.get("room") || generateRandomSessionId()
);
const isMobilePortalMode = initialParams.get("mode") === "mobile";
const isAutoSendEnabled = initialParams.get("autosend") === "1" || initialParams.get("autosend") === "true";
// Short-lived session-scoped token issued by /api/session or /ui-session (held in memory only, never localStorage)
let currentSessionToken = (initialParams.get("token") || "").trim();
let currentMobilePairingUrl = "";

/** @type {Record<string, any> | null} */
let currentStructuredPayload = null;
/** @type {EventSource | null} */
let deskEventSource = null;
/** @type {number | null} */
let deskPollTimer = null;

function getMobileScannerUrl(deskId) {
    const autosend = dom.chkAutosend ? dom.chkAutosend.checked : true;
    const suffix = autosend ? "&autosend=1" : "";
    return `${window.location.origin}/?desk=${encodeURIComponent(deskId)}&mode=mobile${suffix}`;
}

async function updateDeskUi() {
    if (dom.deskChip) dom.deskChip.textContent = currentDeskId;
    if (dom.mobileDeskLabel) dom.mobileDeskLabel.textContent = `Session ${currentDeskId}`;
    if (dom.deskIdInput) dom.deskIdInput.value = currentDeskId;
    if (dom.sendDeskLabel) dom.sendDeskLabel.textContent = currentDeskId;

    const demoHref = `/demo?desk=${encodeURIComponent(currentDeskId)}`;
    if (dom.linkErpDemo) dom.linkErpDemo.href = demoHref;
    if (dom.headerErpDemo) dom.headerErpDemo.href = demoHref;

    if (isMobilePortalMode) {
        return true;
    }

    const autosendFlag = !dom.chkAutosend || dom.chkAutosend.checked ? "1" : "0";
    try {
        const res = await fetch(
            `/ui-session?desk=${encodeURIComponent(currentDeskId)}&autosend=${autosendFlag}`,
            { cache: "no-store" }
        );
        const payload = await res.json().catch(() => ({}));
        if (!res.ok || !payload.session_token) {
            currentSessionToken = "";
            currentMobilePairingUrl = getMobileScannerUrl(currentDeskId);
            if (dom.mobilePairQr) dom.mobilePairQr.removeAttribute("src");
            if (dom.pairListenStatus) {
                dom.pairListenStatus.textContent =
                    payload.error ||
                    `Pairing unavailable (HTTP ${res.status}). Check API_KEY / NODE_ENV in server .env.`;
            }
            return false;
        }

        currentSessionToken = payload.session_token;
        currentMobilePairingUrl = payload.mobile_url || getMobileScannerUrl(currentDeskId);
        if (dom.mobilePairQr) {
            const nextQrSrc = payload.qr_data_url || payload.qr_url;
            dom.mobilePairQr.onerror = () => {
                if (dom.pairListenStatus) {
                    dom.pairListenStatus.textContent =
                        "QR image failed to load. Check server /api/health or reverse proxy settings.";
                }
            };
            dom.mobilePairQr.src = nextQrSrc;
        }
        if (dom.pairListenStatus) {
            dom.pairListenStatus.textContent = `Listening for phone scan on session ${currentDeskId}`;
        }
        return true;
    } catch {
        currentMobilePairingUrl = getMobileScannerUrl(currentDeskId);
        if (dom.pairListenStatus) {
            dom.pairListenStatus.textContent = "Could not connect to server for session pairing.";
        }
        return false;
    }
}

// ─── Camera Controller (4K/1440p + Autofocus + Torch + Multi-Engine) ─────────
const camera = createCameraController({
    video: dom.video,
    canvas: dom.canvas,
    html5QrContainer: dom.html5QrRegion,
    onQrDetected: (rawText, meta) => handleDetectedPayload(rawText, meta),
    onStatus: setStatus,
    onCapabilities: (caps) => {
        if (dom.btnTorch) {
            if (caps.torchSupported) {
                dom.btnTorch.classList.remove("is-hidden");
                dom.btnTorch.classList.toggle("torch-on", Boolean(caps.torchEnabled));
                dom.btnTorch.setAttribute("aria-pressed", String(Boolean(caps.torchEnabled)));
                if (dom.torchLabel) {
                    dom.torchLabel.textContent = caps.torchEnabled ? "Flash On" : "Flash Off";
                }
            } else {
                dom.btnTorch.classList.add("is-hidden");
                dom.btnTorch.classList.remove("torch-on");
                dom.btnTorch.setAttribute("aria-pressed", "false");
            }
        }
        if (dom.zoomSlider && caps.zoom) {
            dom.zoomSlider.min = String(caps.zoom.min || 1);
            dom.zoomSlider.max = String(caps.zoom.max || 3);
            dom.zoomSlider.step = String(caps.zoom.step || 0.1);
            dom.zoomSlider.value = String(caps.zoom.value || 1);
            if (dom.zoomValue) {
                dom.zoomValue.textContent = `${Number(caps.zoom.value || 1).toFixed(1)}x`;
            }
        }
    },
});

// ─── View Helpers ────────────────────────────────────────────────────────────
function showScanner() {
    if (dom.workspaceGrid) dom.workspaceGrid.classList.remove("is-hidden");
    if (dom.scannerSection) dom.scannerSection.style.display = "";
    if (dom.resultSection) dom.resultSection.classList.add("is-hidden");
    if (dom.mobilePairSheet && !isMobilePortalMode) {
        dom.mobilePairSheet.classList.remove("is-hidden");
    }
}

function showResultSection() {
    if (dom.workspaceGrid) dom.workspaceGrid.classList.add("is-hidden");
    if (dom.resultSection) dom.resultSection.classList.remove("is-hidden");
}

function buildSanitizedJsonForPreview(payload) {
    if (!payload) return "";
    const clone = { ...payload };
    if (clone.photo_jpeg_base64) {
        clone.photo_jpeg_base64 = `[data:image/jpeg;base64,... (${clone.photo_jpeg_base64.length} chars)]`;
    }
    if (clone.photoBase64) {
        clone.photoBase64 = `[data:image/jpeg;base64,... (${clone.photoBase64.length} chars)]`;
    }
    if (clone.photo_jp2_base64) {
        clone.photo_jp2_base64 = `[raw JP2 base64 (${clone.photo_jp2_base64.length} chars)]`;
    }
    if (clone.rawQr && clone.rawQr.length > 80) {
        clone.rawQr = `${clone.rawQr.slice(0, 60)}... (${clone.rawQr.length} chars)`;
    }
    return JSON.stringify(clone, null, 2);
}

// ─── Result Rendering (Local Decode OR Synced from Mobile Phone) ─────────────
function renderStructuredResult(structured, badgeLabel) {
    currentStructuredPayload = structured;

    if (dom.nameEnglish) dom.nameEnglish.textContent = structured.name || "-";
    if (dom.dob) {
        dom.dob.textContent = structured.dob
            ? `DOB ${structured.dob}`
            : structured.dob_raw
                ? `DOB ${structured.dob_raw}`
                : "DOB unavailable";
    }
    if (dom.gender) dom.gender.textContent = structured.gender || "-";
    if (dom.addressEnglish) dom.addressEnglish.textContent = structured.address?.full || "-";

    const formattedNumber = structured.aadhaarNumber || formatAadhaarNumber(structured.aadhaarLast4 || "");
    if (dom.frontNumber) dom.frontNumber.textContent = formattedNumber;
    if (dom.mobile) dom.mobile.textContent = structured.mobileLast4 ? `XXXXXX${structured.mobileLast4}` : "-";

    if (dom.referenceDate) {
        if (structured.metadata?.referenceDate) {
            const dt = new Date(structured.metadata.referenceDate);
            dom.referenceDate.textContent = !isNaN(dt.getTime())
                ? dt.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
                : structured.metadata.referenceDate;
        } else {
            dom.referenceDate.textContent = structured.qr_format === "legacy-xml" ? "Legacy XML Card" : "-";
        }
    }

    if (dom.emailRow && dom.emailAddress) {
        if (structured.email) {
            dom.emailAddress.textContent = structured.email;
            dom.emailRow.hidden = false;
        } else if (structured.emailRegistered) {
            dom.emailAddress.textContent = "Registered (Hidden by UIDAI — SHA-256 hash only)";
            dom.emailRow.hidden = false;
        } else {
            dom.emailRow.hidden = true;
        }
    }

    const safePhoto = structured.photo_jpeg_base64 || structured.photoBase64;
    if (dom.photo) {
        if (safePhoto && /^data:image\/(jpeg|png);base64,/.test(safePhoto)) {
            dom.photo.src = safePhoto;
        } else {
            dom.photo.src = defaultPhotoSrc;
        }
    }

    if (dom.verifiedBadgeText) {
        dom.verifiedBadgeText.textContent = badgeLabel || "Secure QR Verified";
    }

    if (dom.jsonPreview) {
        dom.jsonPreview.textContent = buildSanitizedJsonForPreview(structured);
    }

    if (dom.erpSendStatus) {
        dom.erpSendStatus.textContent = "";
        dom.erpSendStatus.className = "erp-send-status";
    }
    if (dom.btnSendErp) {
        dom.btnSendErp.disabled = false;
    }

    showResultSection();
}

async function handleDetectedPayload(rawText, meta = {}) {
    const safeText = (rawText || "").trim();
    if (!safeText) {
        setStatus("QR data is empty", "error");
        return;
    }

    try {
        await camera.stopCamera();
        updateStartButtonState(false);
        if (dom.placeholder) dom.placeholder.style.display = "none";

        const fields = await decodeAadhaarQR(safeText);

        let photoJpegDataUrl = null;
        if (fields.imageBytes && fields.imageBytes.length) {
            const comment = extractComment(fields.imageBytes);
            if (comment) console.log("JP2 comment:", comment);
            try {
                const decodedImg = await decodeJp2Image(fields.imageBytes, { mimeType: "image/jpeg", quality: 0.92 });
                if (decodedImg && decodedImg.data) {
                    photoJpegDataUrl = decodedImg.data;
                }
            } catch (err) {
                console.warn("JP2-to-JPEG browser conversion failed (raw photo_jp2_base64 preserved):", err);
            }
        }

        const structured = formatAadhaarJson(fields, photoJpegDataUrl, safeText, {
            deskId: currentDeskId,
            engine: meta.engine || "direct",
        });

        const fmtTag = fields.qr_format === "legacy-xml" ? "Legacy XML" : "Secure QR";
        const engineTag = meta.engine ? ` · ${meta.engine}` : "";
        renderStructuredResult(structured, `${fmtTag} Verified${engineTag}`);
        setStatus(`Decoded ${fmtTag} successfully`, "success");

        if (isAutoSendEnabled) {
            await sendToErpDesk();
        }
    } catch (e) {
        setStatus("Decode error: " + (e.message || e), "error");
        console.error(e);
    } finally {
        if (dom.btnStart) dom.btnStart.disabled = false;
    }
}

// ─── Send Decoded Patient Payload to ERP Check-In API ────────────────────────
async function sendToErpDesk() {
    if (!currentStructuredPayload || !dom.btnSendErp) return;

    dom.btnSendErp.disabled = true;
    if (dom.erpSendStatus) {
        dom.erpSendStatus.textContent = `Sending to /api/patient-checkin (Desk ${currentDeskId})...`;
        dom.erpSendStatus.className = "erp-send-status";
    }

    try {
        const headers = { "Content-Type": "application/json" };
        if (currentSessionToken) {
            headers["X-Session-Token"] = currentSessionToken;
        }
        const res = await fetch(`/api/patient-checkin?desk=${encodeURIComponent(currentDeskId)}`, {
            method: "POST",
            headers,
            body: JSON.stringify({
                desk_id: currentDeskId,
                data: currentStructuredPayload,
            }),
        });
        const json = await res.json();
        if (!res.ok || !json.success) {
            throw new Error(json.error || `HTTP ${res.status}`);
        }

        if (dom.erpSendStatus) {
            dom.erpSendStatus.textContent = `Sent to ERP Desk ${currentDeskId} at ${new Date().toLocaleTimeString()}`;
            dom.erpSendStatus.className = "erp-send-status ok";
        }
    } catch (err) {
        dom.btnSendErp.disabled = false;
        if (dom.erpSendStatus) {
            dom.erpSendStatus.textContent = `Transfer failed: ${err.message}`;
            dom.erpSendStatus.className = "erp-send-status err";
        }
    }
}

// ─── Desktop Listener for Incoming Mobile Phone Scans ────────────────────────
function stopDeskListener() {
    if (deskEventSource) {
        deskEventSource.close();
        deskEventSource = null;
    }
    if (deskPollTimer) {
        clearInterval(deskPollTimer);
        deskPollTimer = null;
    }
}

function startDeskListener() {
    stopDeskListener();
    if (isMobilePortalMode) return;

    const handleIncoming = (data) => {
        if (!data || typeof data !== "object") return;
        const fmtTag = data.qr_format === "legacy-xml" ? "Legacy XML" : "Secure QR";
        renderStructuredResult(data, `${fmtTag} · Received from mobile phone`);
        if (dom.erpSendStatus) {
            dom.erpSendStatus.textContent = `Received wirelessly from mobile scanner on Desk ${currentDeskId}.`;
            dom.erpSendStatus.className = "erp-send-status ok";
        }
    };

    if (typeof EventSource !== "undefined") {
        const tokenParam = currentSessionToken ? `&token=${encodeURIComponent(currentSessionToken)}` : "";
        deskEventSource = new EventSource(
            `/api/patient-checkin/stream?desk=${encodeURIComponent(currentDeskId)}${tokenParam}`
        );
        deskEventSource.addEventListener("checkin", (evt) => {
            try {
                const parsed = JSON.parse(evt.data);
                if (parsed?.data) handleIncoming(parsed.data);
            } catch {
                // ignore malformed SSE event
            }
        });
    }

    deskPollTimer = window.setInterval(async () => {
        try {
            const headers = currentSessionToken ? { "X-Session-Token": currentSessionToken } : {};
            const res = await fetch(`/api/patient-checkin?desk=${encodeURIComponent(currentDeskId)}&peek=0`, {
                headers,
            });
            if (res.status === 503 || res.status === 401) {
                stopDeskListener();
                return;
            }
            if (!res.ok) return;
            const json = await res.json();
            if (json.status === "ready" && json.data) {
                handleIncoming(json.data);
            }
        } catch {
            // ignore transient polling errors
        }
    }, 3000);
}

// ─── Camera UI State ─────────────────────────────────────────────────────────
function updateStartButtonState(isRunning) {
    if (dom.btnStartLabel) {
        dom.btnStartLabel.textContent = isRunning ? "Stop Camera" : "Start Camera";
    }
    if (dom.btnSwitch) {
        dom.btnSwitch.disabled = !isRunning;
    }
    if (dom.cameraToolsBar) {
        dom.cameraToolsBar.classList.toggle("is-hidden", !isRunning);
    }
    if (dom.placeholder) {
        dom.placeholder.style.display = isRunning ? "none" : "flex";
    }
}

async function scanAgain() {
    currentStructuredPayload = null;
    if (dom.jsonPreview) dom.jsonPreview.classList.add("is-hidden");
    if (dom.btnToggleJson) dom.btnToggleJson.textContent = "Show JSON";
    showScanner();
    if (isMobilePortalMode) {
        const started = await camera.startCamera();
        updateStartButtonState(started);
    } else {
        updateStartButtonState(false);
        setStatus("Ready for next scan");
    }
}

// ─── Event Wiring ────────────────────────────────────────────────────────────
function initEvents() {
    if (dom.btnStart) {
        const triggerStartToggle = async () => {
            if (camera.isScanning()) {
                await camera.stopCamera();
                updateStartButtonState(false);
                setStatus("Camera stopped");
                return;
            }
            dom.btnStart.disabled = true;
            const started = await camera.startCamera();
            updateStartButtonState(started);
            dom.btnStart.disabled = false;
        };

        dom.btnStart.addEventListener("click", triggerStartToggle);

        if (dom.placeholder) {
            dom.placeholder.addEventListener("click", () => {
                if (!camera.isScanning() && !dom.btnStart.disabled) {
                    triggerStartToggle();
                }
            });
            dom.placeholder.addEventListener("keydown", (e) => {
                if ((e.key === "Enter" || e.key === " ") && !camera.isScanning() && !dom.btnStart.disabled) {
                    e.preventDefault();
                    triggerStartToggle();
                }
            });
        }
    }

    if (dom.btnSwitch) {
        dom.btnSwitch.addEventListener("click", async () => {
            const started = await camera.switchCamera();
            updateStartButtonState(started);
        });
    }

    if (dom.btnTorch) {
        dom.btnTorch.addEventListener("click", () => {
            camera.toggleTorch();
        });
    }

    if (dom.btnDeepScan) {
        dom.btnDeepScan.addEventListener("click", async () => {
            dom.btnDeepScan.disabled = true;
            await camera.captureAndDeepScan();
            dom.btnDeepScan.disabled = false;
        });
    }

    if (dom.zoomSlider) {
        dom.zoomSlider.addEventListener("input", () => {
            const val = Number(dom.zoomSlider.value);
            if (dom.zoomValue) dom.zoomValue.textContent = `${val.toFixed(1)}x`;
            camera.setZoom(val);
        });
    }

    if (dom.engineSelect) {
        dom.engineSelect.addEventListener("change", () => {
            camera.setEngineMode(dom.engineSelect.value);
        });
    }

    if (dom.btnUpload && dom.fileInput) {
        dom.btnUpload.addEventListener("click", () => dom.fileInput.click());
        dom.fileInput.addEventListener("change", (event) => {
            handleFileUpload(event, {
                canvas: dom.canvas,
                onQrDetected: (text, meta) => handleDetectedPayload(text, meta),
                onStatus: setStatus,
                onPlaceholderHide: () => {
                    if (dom.placeholder) dom.placeholder.style.display = "none";
                },
            });
        });
    }

    if (dom.btnTogglePair && dom.mobilePairSheet) {
        dom.btnTogglePair.addEventListener("click", () => {
            dom.mobilePairSheet.scrollIntoView({ behavior: "smooth", block: "start" });
        });
    }

    if (dom.chkAutosend) {
        dom.chkAutosend.addEventListener("change", async () => {
            const ready = await updateDeskUi();
            if (ready) startDeskListener();
        });
    }

    if (dom.btnApplyDesk && dom.deskIdInput) {
        const applyDesk = async () => {
            currentDeskId = sanitizeDeskId(dom.deskIdInput.value);
            const url = new URL(window.location.href);
            url.searchParams.set("desk", currentDeskId);
            window.history.replaceState({}, "", url.toString());
            const ready = await updateDeskUi();
            if (ready) startDeskListener();
            else stopDeskListener();
        };
        dom.btnApplyDesk.addEventListener("click", applyDesk);
        dom.deskIdInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                applyDesk();
            }
        });
    }

    if (dom.btnNewSession) {
        dom.btnNewSession.addEventListener("click", async () => {
            currentDeskId = generateRandomSessionId();
            const url = new URL(window.location.href);
            url.searchParams.set("desk", currentDeskId);
            window.history.replaceState({}, "", url.toString());
            const ready = await updateDeskUi();
            if (ready) startDeskListener();
            else stopDeskListener();
        });
    }

    if (dom.btnCopyMobileLink) {
        dom.btnCopyMobileLink.addEventListener("click", async () => {
            const mobileUrl = currentMobilePairingUrl || getMobileScannerUrl(currentDeskId);
            try {
                await navigator.clipboard.writeText(mobileUrl);
                dom.btnCopyMobileLink.textContent = "Copied";
                setTimeout(() => {
                    dom.btnCopyMobileLink.textContent = "Copy Mobile Link";
                }, 1800);
            } catch {
                dom.btnCopyMobileLink.textContent = "Copy Failed";
            }
        });
    }

    if (dom.backToScanner) dom.backToScanner.addEventListener("click", scanAgain);
    if (dom.btnSendErp) dom.btnSendErp.addEventListener("click", sendToErpDesk);

    if (dom.btnToggleJson && dom.jsonPreview) {
        dom.btnToggleJson.addEventListener("click", () => {
            const hidden = dom.jsonPreview.classList.toggle("is-hidden");
            dom.btnToggleJson.textContent = hidden ? "Show JSON" : "Hide JSON";
        });
    }

    if (dom.btnCopyJson) {
        dom.btnCopyJson.addEventListener("click", async () => {
            if (!currentStructuredPayload) return;
            try {
                await navigator.clipboard.writeText(JSON.stringify(currentStructuredPayload, null, 2));
                dom.btnCopyJson.textContent = "Copied";
                setTimeout(() => {
                    dom.btnCopyJson.textContent = "Copy JSON";
                }, 1800);
            } catch {
                dom.btnCopyJson.textContent = "Copy Failed";
            }
        });
    }

    if (dom.photo) {
        dom.photo.addEventListener("error", () => {
            dom.photo.src = defaultPhotoSrc;
        });
    }
}

// ─── Bootstrap ───────────────────────────────────────────────────────────────
async function init() {
    initEvents();
    const deskReady = await updateDeskUi();

    if (isMobilePortalMode) {
        if (dom.mobilePairSheet) dom.mobilePairSheet.classList.add("is-hidden");
        if (dom.workspaceGrid) dom.workspaceGrid.classList.add("single-column");
        if (dom.topbarNav) dom.topbarNav.classList.add("is-hidden");
        if (dom.headerErpDemo) dom.headerErpDemo.classList.add("is-hidden");
        if (dom.mobileDeskLabel) dom.mobileDeskLabel.classList.remove("is-hidden");
        if (dom.btnTogglePair) dom.btnTogglePair.classList.add("is-hidden");
        if (dom.pageTitle) dom.pageTitle.textContent = "Mobile QR Scanner";
        if (dom.appbarSubtitle) {
            dom.appbarSubtitle.textContent = isAutoSendEnabled
                ? `Paired to Session ${currentDeskId} · Auto-send enabled`
                : `Paired to Session ${currentDeskId} · Tap Send after scan`;
        }
    } else if (deskReady) {
        startDeskListener();
    }

    const data = initialParams.get("data");
    if (data) {
        if (dom.workspaceGrid) dom.workspaceGrid.classList.add("is-hidden");
        await handleDetectedPayload(data, { engine: "url-param" });
    } else {
        showScanner();
        if (isMobilePortalMode) {
            const started = await camera.startCamera();
            updateStartButtonState(started);
        } else {
            setStatus("Tap Start Camera or pair your phone with the QR code");
        }
    }
}

init();
