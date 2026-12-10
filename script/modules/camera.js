/**
 * @module modules/camera
 * @description Ultra-HD (4K / 1440p / 1080p) camera controller with:
 * - Continuous autofocus & flashlight/torch toggle
 * - Hardware zoom (or crop-zoom fallback) so phones stay at crisp focal distance
 * - Center guide-box cropping (up to 1600px native detail) for dense Aadhaar QRs
 * - Automatic live Xerox photocopy enhancement cycling (raw -> contrast+sharpen
 *   -> anti-toner-bleed -> local adaptive threshold)
 * - One-tap `captureAndDeepScan()` using `ImageCapture.takePhoto()` at high
 *   hardware sensor resolution (up to 4096px) for faded/toner-bled Xerox copies
 * - Multi-engine QR cascade: Sec-ant/zxing-wasm -> mebjas/html5-qrcode -> jsQR
 */
import {
    initZxingWasm,
    isZxingReady,
    isHtml5QrcodeReady,
    decodeQrFromImageData,
    decodeQrFromFile,
} from "./qr_engines.js";

function formatCameraError(e) {
    if (!e) return "Unknown camera error";
    if (e.name === "NotAllowedError" || e.name === "PermissionDeniedError") {
        return "Camera permission denied. Please allow camera access in browser settings.";
    }
    if (e.name === "NotFoundError" || e.name === "DevicesNotFoundError") {
        return "No camera found on this device.";
    }
    if (e.name === "NotReadableError" || e.name === "TrackStartError") {
        return "Camera is in use by another app or tab.";
    }
    if (e.name === "OverconstrainedError" || e.name === "ConstraintNotSatisfiedError") {
        return "Requested resolution/focus is not supported by this camera.";
    }
    return e.message || String(e);
}

async function requestUserMedia(constraints) {
    const isLocalhost =
        typeof window !== "undefined" &&
        (window.location.hostname === "localhost" ||
            window.location.hostname === "127.0.0.1" ||
            window.location.hostname === "[::1]");

    const isSecure = typeof window !== "undefined" && (window.isSecureContext || isLocalhost);
    if (!isSecure) {
        const origin = typeof window !== "undefined" ? window.location.origin : "insecure origin";
        throw new Error(
            `Camera requires HTTPS or localhost (${origin}). Open the HTTPS mobile link or use Upload.`
        );
    }

    if (navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function") {
        return await navigator.mediaDevices.getUserMedia(constraints);
    }

    const legacyGetUserMedia =
        navigator.getUserMedia ||
        navigator.webkitGetUserMedia ||
        navigator.mozGetUserMedia ||
        navigator.msGetUserMedia;

    if (legacyGetUserMedia) {
        return new Promise((resolve, reject) => {
            legacyGetUserMedia.call(navigator, constraints, resolve, reject);
        });
    }

    throw new Error("Camera API is not supported in this browser.");
}

async function acquireHighResStream(facingMode) {
    const constraintLadder = [
        {
            audio: false,
            video: {
                facingMode: { ideal: facingMode },
                width: { ideal: 3840 },
                height: { ideal: 2160 },
            },
        },
        {
            audio: false,
            video: {
                facingMode: { ideal: facingMode },
                width: { ideal: 2560 },
                height: { ideal: 1440 },
            },
        },
        {
            audio: false,
            video: {
                facingMode: { ideal: facingMode },
                width: { ideal: 1920 },
                height: { ideal: 1080 },
            },
        },
        {
            audio: false,
            video: {
                facingMode: { ideal: facingMode },
                width: { ideal: 1280 },
                height: { ideal: 720 },
            },
        },
        {
            audio: false,
            video: { facingMode: { ideal: facingMode } },
        },
        { audio: false, video: true },
    ];

    let lastErr = null;
    for (const constraints of constraintLadder) {
        try {
            return await requestUserMedia(constraints);
        } catch (err) {
            lastErr = err;
            if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError" || err.name === "NotFoundError") {
                throw err;
            }
        }
    }
    throw lastErr || new Error("Could not open camera stream.");
}

async function attachAndPlayVideo(videoEl, mediaStream) {
    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.autoplay = true;
    videoEl.setAttribute("muted", "");
    videoEl.setAttribute("playsinline", "");
    videoEl.style.display = "block";
    videoEl.srcObject = mediaStream;

    await new Promise((resolve) => {
        if (videoEl.readyState >= 1 && videoEl.videoWidth > 0) {
            resolve();
            return;
        }
        const timer = setTimeout(resolve, 2000);
        const onReady = () => {
            clearTimeout(timer);
            videoEl.removeEventListener("loadedmetadata", onReady);
            videoEl.removeEventListener("canplay", onReady);
            resolve();
        };
        videoEl.addEventListener("loadedmetadata", onReady);
        videoEl.addEventListener("canplay", onReady);
    });

    await videoEl.play();
}

export function createCameraController({
    video,
    canvas,
    html5QrContainer = null,
    onQrDetected,
    onStatus,
    onCapabilities = () => {},
}) {
    const isMobile = typeof navigator !== "undefined" && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);

    let stream = null;
    let videoTrack = null;
    let facingMode = isMobile ? "environment" : "user";
    let scanning = false;
    let animFrame = null;
    let inFlight = false;
    let frameCounter = 0;

    let torchSupported = false;
    let torchEnabled = false;
    let zoomInfo = { supported: false, min: 1, max: 3, step: 0.1, value: 1 };
    let digitalCropZoom = 1;
    let xeroxLiveBoost = true;

    /** @type {"auto" | "zxing" | "html5-qrcode"} */
    let engineMode = "auto";
    let html5QrInstance = null;

    initZxingWasm();

    function getActiveTrack() {
        if (videoTrack) return videoTrack;
        if (html5QrContainer) {
            const innerVideo = html5QrContainer.querySelector("video");
            const innerStream = innerVideo?.srcObject;
            if (innerStream && typeof innerStream.getVideoTracks === "function") {
                return innerStream.getVideoTracks()[0] || null;
            }
        }
        return null;
    }

    function emitCapabilities(extra = {}) {
        onCapabilities({
            torchSupported,
            torchEnabled,
            zoom: { ...zoomInfo },
            ...extra,
        });
    }

    async function inspectAndOptimizeTrack(track, activeEngineLabel) {
        videoTrack = track;
        torchSupported = false;
        torchEnabled = false;
        zoomInfo = { supported: false, min: 1, max: 3, step: 0.1, value: 1 };
        digitalCropZoom = 1;

        if (!track) {
            emitCapabilities({ engine: activeEngineLabel });
            return;
        }

        const caps = typeof track.getCapabilities === "function" ? track.getCapabilities() : {};
        let settings = typeof track.getSettings === "function" ? track.getSettings() : {};

        // If the browser opened a lower-res stream than the sensor supports, try upgrading up to 4K/1440p
        const maxCapW = caps.width && typeof caps.width.max === "number" ? caps.width.max : 0;
        const maxCapH = caps.height && typeof caps.height.max === "number" ? caps.height.max : 0;
        const curW = settings.width || 0;
        const curH = settings.height || 0;
        if (maxCapW >= 1920 && maxCapH >= 1080 && (curW < Math.min(maxCapW, 2560) || curH < Math.min(maxCapH, 1440))) {
            try {
                await track.applyConstraints({
                    width: { ideal: Math.min(maxCapW, 3840) },
                    height: { ideal: Math.min(maxCapH, 2160) },
                });
                settings = typeof track.getSettings === "function" ? track.getSettings() : settings;
            } catch (err) {
                console.debug("Could not bump track resolution via applyConstraints:", err);
            }
        }

        let focusMode = settings.focusMode || "default";
        if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) {
            try {
                await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] });
                focusMode = "continuous";
            } catch (err) {
                console.debug("Could not apply continuous autofocus constraint:", err);
            }
        }

        torchSupported = Boolean(caps.torch);

        if (caps.zoom && typeof caps.zoom.min === "number" && typeof caps.zoom.max === "number" && caps.zoom.max > caps.zoom.min) {
            const clampedMax = Math.min(caps.zoom.max, 4);
            const defaultZoom = typeof settings.zoom === "number" ? settings.zoom : caps.zoom.min;
            zoomInfo = {
                supported: true,
                min: caps.zoom.min,
                max: clampedMax,
                step: caps.zoom.step || 0.1,
                value: defaultZoom,
            };
        }

        emitCapabilities({
            width: settings.width,
            height: settings.height,
            focusMode,
            engine: activeEngineLabel,
        });
    }

    async function setTorch(enabled) {
        const track = getActiveTrack();
        if (!track || !torchSupported) return false;
        try {
            await track.applyConstraints({ advanced: [{ torch: Boolean(enabled) }] });
            torchEnabled = Boolean(enabled);
            emitCapabilities();
            return true;
        } catch (err) {
            console.warn("Torch toggle failed:", err);
            onStatus("Torch toggle not supported on this lens", "error");
            return false;
        }
    }

    async function toggleTorch() {
        return setTorch(!torchEnabled);
    }

    async function setZoom(level) {
        const numeric = Number(level);
        if (isNaN(numeric) || numeric < 1) return false;

        const track = getActiveTrack();
        if (track && zoomInfo.supported) {
            const clamped = Math.max(zoomInfo.min, Math.min(zoomInfo.max, numeric));
            try {
                await track.applyConstraints({ advanced: [{ zoom: clamped }] });
                zoomInfo = { ...zoomInfo, value: clamped };
                emitCapabilities();
                return true;
            } catch (err) {
                console.debug("Hardware zoom constraint failed, using crop zoom:", err);
            }
        }

        digitalCropZoom = Math.max(1, Math.min(2.5, numeric));
        zoomInfo = { ...zoomInfo, value: digitalCropZoom };
        emitCapabilities();
        return true;
    }

    async function stopHtml5QrFallback() {
        if (html5QrInstance) {
            try {
                if (html5QrInstance.isScanning) {
                    await html5QrInstance.stop();
                }
                html5QrInstance.clear();
            } catch (err) {
                console.debug("html5-qrcode stop cleanup:", err);
            }
            html5QrInstance = null;
        }
        if (html5QrContainer) {
            html5QrContainer.classList.add("is-hidden");
            html5QrContainer.innerHTML = "";
        }
        if (video) {
            video.style.display = "";
        }
    }

    async function startHtml5QrFallback() {
        if (!isHtml5QrcodeReady() || !html5QrContainer) {
            throw new Error("html5-qrcode fallback engine is not available.");
        }

        if (!html5QrContainer.id) {
            html5QrContainer.id = "html5-qrcode-region";
        }

        if (video) video.style.display = "none";
        html5QrContainer.classList.remove("is-hidden");

        const formats = window.Html5QrcodeSupportedFormats
            ? [window.Html5QrcodeSupportedFormats.QR_CODE]
            : undefined;

        html5QrInstance = new window.Html5Qrcode(html5QrContainer.id, {
            formatsToSupport: formats,
            verbose: false,
        });

        await html5QrInstance.start(
            { facingMode },
            {
                fps: 20,
                qrbox: (viewfinderWidth, viewfinderHeight) => {
                    const edge = Math.floor(Math.min(viewfinderWidth, viewfinderHeight) * 0.72);
                    return { width: edge, height: edge };
                },
                videoConstraints: {
                    facingMode: { ideal: facingMode },
                    width: { ideal: 2560 },
                    height: { ideal: 1440 },
                },
            },
            (decodedText) => {
                if (!scanning) return;
                const trimmed = (decodedText || "").trim();
                if (!trimmed) return;
                scanning = false;
                onStatus("QR detected via html5-qrcode! Decoding...", "active");
                stopCamera();
                onQrDetected(trimmed, { engine: "html5-qrcode" });
            },
            () => {}
        );

        scanning = true;
        const innerTrack = getActiveTrack();
        await inspectAndOptimizeTrack(innerTrack, "html5-qrcode");
        onStatus("Scanning (html5-qrcode fallback, Ultra-HD)... align QR in box", "active");
        return true;
    }

    async function startCamera() {
        await stopCamera();
        onStatus("Starting Ultra-HD (1440p/4K) camera & Xerox QR engine...", "active");

        try {
            const zxingOk = await initZxingWasm();
            const shouldUseHtml5Fallback =
                engineMode === "html5-qrcode" ||
                (!zxingOk && typeof window.jsQR !== "function" && isHtml5QrcodeReady());

            if (shouldUseHtml5Fallback && html5QrContainer) {
                return await startHtml5QrFallback();
            }

            stream = await acquireHighResStream(facingMode);
            await attachAndPlayVideo(video, stream);

            if (!video.videoWidth || !video.videoHeight) {
                stream.getTracks().forEach((t) => t.stop());
                stream = await requestUserMedia({ audio: false, video: true });
                await attachAndPlayVideo(video, stream);
            }

            const track = stream.getVideoTracks()[0] || null;
            const activeLabel = isZxingReady() ? "zxing-wasm" : "jsQR";
            await inspectAndOptimizeTrack(track, activeLabel);

            const settings = track && typeof track.getSettings === "function" ? track.getSettings() : {};
            const resTag = settings.width && settings.height ? `${settings.width}×${settings.height}` : "HD";

            scanning = true;
            inFlight = false;
            frameCounter = 0;

            onStatus(`Scanning (${activeLabel} · ${resTag} · Xerox Boost ON) — hold steady or tap Deep Scan`, "active");
            scanLoop();
            return true;
        } catch (e) {
            await stopCamera();
            onStatus("Camera error: " + formatCameraError(e), "error");
            return false;
        }
    }

    async function stopCamera() {
        scanning = false;
        inFlight = false;
        if (animFrame) {
            cancelAnimationFrame(animFrame);
            animFrame = null;
        }

        await stopHtml5QrFallback();

        if (stream) {
            stream.getTracks().forEach((t) => t.stop());
            stream = null;
        }
        videoTrack = null;
        torchSupported = false;
        torchEnabled = false;
        zoomInfo = { supported: false, min: 1, max: 3, step: 0.1, value: 1 };
        digitalCropZoom = 1;
        if (video) {
            video.srcObject = null;
        }
        emitCapabilities();
    }

    async function switchCamera() {
        facingMode = facingMode === "environment" ? "user" : "environment";
        return await startCamera();
    }

    async function setEngineMode(nextMode) {
        if (nextMode !== "auto" && nextMode !== "zxing" && nextMode !== "html5-qrcode") return;
        const wasScanning = scanning;
        engineMode = nextMode;
        if (wasScanning) {
            await startCamera();
        }
    }

    /**
     * Captures a full-resolution still photo (using hardware `ImageCapture.takePhoto()`
     * when available for full 8–12MP sensor clarity, or full native video frame otherwise)
     * and runs the exhaustive Xerox Deep-Scan pipeline across smart crops + all 3 engines.
     *
     * @returns {Promise<boolean>} True if a QR code was decoded.
     */
    async function captureAndDeepScan() {
        const track = getActiveTrack();
        const activeVideo =
            video && video.videoWidth > 0
                ? video
                : html5QrContainer?.querySelector("video") || null;

        if (!track && !activeVideo) {
            onStatus("Start the camera first before using Deep Scan", "error");
            return false;
        }

        const wasScanning = scanning;
        scanning = false;
        if (animFrame) {
            cancelAnimationFrame(animFrame);
            animFrame = null;
        }

        onStatus("Capturing full-resolution still photo for Xerox Deep Scan...", "active");

        try {
            let photoBlob = null;

            // Prefer full-sensor hardware still capture (requests up to 4096px from 12-100MP sensors)
            if (track && typeof window.ImageCapture === "function") {
                try {
                    const ic = new window.ImageCapture(track);
                    let photoSettings = undefined;
                    if (typeof ic.getPhotoCapabilities === "function") {
                        try {
                            const photoCaps = await ic.getPhotoCapabilities();
                            const maxW = photoCaps?.imageWidth?.max;
                            const maxH = photoCaps?.imageHeight?.max;
                            if (typeof maxW === "number" && typeof maxH === "number" && maxW > 0 && maxH > 0) {
                                // Cap at 4096px edge to get crisp ~12-16MP sensor detail without exhausting mobile RAM
                                const scale = Math.min(1, 4096 / Math.max(maxW, maxH));
                                photoSettings = {
                                    imageWidth: Math.max(photoCaps.imageWidth.min || 640, Math.round(maxW * scale)),
                                    imageHeight: Math.max(photoCaps.imageHeight.min || 480, Math.round(maxH * scale)),
                                };
                            }
                        } catch {
                            // Use default takePhoto settings if getPhotoCapabilities is unsupported
                        }
                    }
                    photoBlob = photoSettings ? await ic.takePhoto(photoSettings) : await ic.takePhoto();
                } catch (icErr) {
                    console.debug("ImageCapture.takePhoto unavailable, using native video frame:", icErr);
                }
            }

            // Fallback: capture full uncompressed native video frame (no downscale)
            if (!photoBlob && activeVideo && activeVideo.videoWidth > 0) {
                const snapCanvas = document.createElement("canvas");
                snapCanvas.width = activeVideo.videoWidth;
                snapCanvas.height = activeVideo.videoHeight;
                snapCanvas.getContext("2d").drawImage(activeVideo, 0, 0);
                photoBlob = await new Promise((resolve) =>
                    snapCanvas.toBlob((b) => resolve(b), "image/png")
                );
            }

            if (!photoBlob) {
                throw new Error("Could not capture camera frame.");
            }

            const result = await decodeQrFromFile(photoBlob, canvas, (msg) => {
                onStatus(msg, "active");
            });

            if (result && result.text) {
                onStatus(`QR detected (${result.engine})! Decoding...`, "active");
                onQrDetected(result.text, { engine: result.engine });
                return true;
            }

            onStatus(
                "No QR found in Xerox snap — move slightly closer/further for sharper focus, turn on Flash, or crop QR closer",
                "error"
            );
            if (wasScanning && video && video.srcObject) {
                scanning = true;
                scanLoop();
            }
            return false;
        } catch (err) {
            onStatus("Deep Scan failed: " + (err.message || err), "error");
            if (wasScanning && video && video.srcObject) {
                scanning = true;
                scanLoop();
            }
            return false;
        }
    }

    function scanLoop() {
        if (!scanning) return;

        if (!inFlight && video && video.readyState >= video.HAVE_CURRENT_DATA && video.videoWidth > 0) {
            inFlight = true;
            frameCounter += 1;

            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const minSide = Math.min(vw, vh);

            // Tight center crop aligned to visual guide box, optionally zoomed in digitally
            const cropFraction = Math.max(0.32, 0.74 / digitalCropZoom);
            const cropSize = Math.round(minSide * cropFraction);
            const sx = Math.round((vw - cropSize) / 2);
            const sy = Math.round((vh - cropSize) / 2);

            // Preserve native 1440p/4K sensor detail (up to 1600px square crop) so tiny Xerox modules stay crisp
            const targetSize = Math.min(cropSize, 1600);
            if (canvas.width !== targetSize || canvas.height !== targetSize) {
                canvas.width = targetSize;
                canvas.height = targetSize;
            }

            const ctx = canvas.getContext("2d", { willReadFrequently: true });
            ctx.drawImage(video, sx, sy, cropSize, cropSize, 0, 0, targetSize, targetSize);
            const imgData = ctx.getImageData(0, 0, targetSize, targetSize);

            // Rotate Xerox enhancement passes across consecutive frames:
            // 0 = raw, 1 = contrast+sharpen, 2 = anti-toner-bleed, 3 = adaptive threshold
            const xeroxPass = xeroxLiveBoost ? frameCounter % 4 : 0;
            const allowJsQrFallback = engineMode === "auto" && (xeroxPass === 3 || !isZxingReady());

            decodeQrFromImageData(imgData, { xeroxPass, allowJsQrFallback })
                .then((found) => {
                    if (!scanning) return;
                    if (found && found.text) {
                        scanning = false;
                        onStatus(`QR detected (${found.engine})! Decoding...`, "active");
                        onQrDetected(found.text, { engine: found.engine });
                    }
                })
                .catch((err) => {
                    console.debug("Frame decode error:", err);
                })
                .finally(() => {
                    inFlight = false;
                    if (scanning) {
                        animFrame = requestAnimationFrame(scanLoop);
                    }
                });
            return;
        }

        animFrame = requestAnimationFrame(scanLoop);
    }

    return {
        startCamera,
        stopCamera,
        switchCamera,
        toggleTorch,
        setTorch,
        setZoom,
        setEngineMode,
        captureAndDeepScan,
        isScanning: () => scanning,
        isTorchSupported: () => torchSupported,
        isTorchEnabled: () => torchEnabled,
    };
}

export async function handleFileUpload(event, { canvas, onQrDetected, onStatus, onPlaceholderHide }) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    onStatus("Running Xerox Deep Scan (zxing-wasm -> contrast/debleed/adaptive -> html5-qrcode -> jsQR)...", "active");

    try {
        const result = await decodeQrFromFile(file, canvas, (stepMsg) => {
            onStatus(stepMsg, "active");
        });
        event.target.value = "";

        if (result && result.text) {
            onPlaceholderHide();
            onStatus(`QR detected (${result.engine})! Decoding...`, "active");
            onQrDetected(result.text, { engine: result.engine });
        } else {
            onStatus(
                "No QR code found — for Xerox copies, take a crisp close-up photo of just the large QR code in bright light and upload",
                "error"
            );
        }
    } catch (err) {
        event.target.value = "";
        onStatus("Could not scan image: " + (err.message || err), "error");
    }
}
