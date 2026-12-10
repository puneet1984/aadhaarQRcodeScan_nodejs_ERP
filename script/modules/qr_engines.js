/**
 * @module modules/qr_engines
 * @description Multi-engine QR decoder pipeline with dedicated Xerox photocopy
 * enhancement passes for dense, low-contrast, toner-bled Aadhaar QR codes:
 *
 * 1. Primary:    Sec-ant/zxing-wasm (C++ zxing-cpp WASM with tryHarder, tryRotate,
 *                tryInvert, tryDownscale, tryDenoise, LocalAverage & GlobalHistogram)
 * 2. Fallback 1: mebjas/html5-qrcode (live scanner fallback + file scan fallback)
 * 3. Fallback 2: jsQR (fast pure-JS pixel matrix fallback)
 */
import {
    enhanceContrastAndSharpen,
    enhanceAntiTonerBleed,
    adaptiveLocalThreshold,
    cropCanvasToImageData,
    buildSmartRegions,
} from "./image_enhance.js";

let zxingApi = null;
let zxingReady = false;
let zxingInitPromise = null;

export async function initZxingWasm() {
    if (zxingReady && zxingApi) return true;
    if (zxingInitPromise) return zxingInitPromise;

    zxingInitPromise = (async () => {
        try {
            const mod = await import("/vendor/zxing-wasm/es/reader/index.js");
            mod.prepareZXingModule({
                overrides: {
                    locateFile: (filePath, prefix) => {
                        if (filePath.endsWith(".wasm")) {
                            return "/vendor/zxing-wasm/reader/zxing_reader.wasm";
                        }
                        return prefix + filePath;
                    },
                },
                fireImmediately: true,
            });
            zxingApi = mod;
            zxingReady = true;
            return true;
        } catch (err) {
            console.warn("zxing-wasm initialization failed, falling back to html5-qrcode / jsQR:", err);
            zxingReady = false;
            return false;
        }
    })();

    return zxingInitPromise;
}

export function isZxingReady() {
    return zxingReady && Boolean(zxingApi);
}

export function isHtml5QrcodeReady() {
    return typeof window !== "undefined" && typeof window.Html5Qrcode === "function";
}

async function runZxingOnInput(input, opts = {}) {
    if (!zxingReady) {
        await initZxingWasm();
    }
    if (!zxingReady || !zxingApi) return null;

    try {
        const results = await zxingApi.readBarcodes(input, {
            formats: ["QRCode"],
            tryHarder: true,
            tryRotate: true,
            tryInvert: true,
            tryDownscale: true,
            tryDenoise: Boolean(opts.tryDenoise),
            binarizer: opts.binarizer || "LocalAverage",
            maxNumberOfSymbols: 1,
        });
        if (results && results.length > 0 && results[0].text) {
            return results[0].text.trim();
        }
    } catch (err) {
        console.debug("zxing-wasm decode pass error:", err);
    }
    return null;
}

function runJsQrOnImageData(imageData) {
    if (typeof window === "undefined" || typeof window.jsQR !== "function") return null;
    try {
        const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: "attemptBoth",
        });
        if (code && code.data && code.data.trim()) {
            return code.data.trim();
        }
    } catch {
        // ignore
    }
    return null;
}

async function runHtml5QrOnBlob(blob) {
    if (!isHtml5QrcodeReady()) return null;
    const tempId = `html5qr-file-probe-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const probeEl = document.createElement("div");
    probeEl.id = tempId;
    probeEl.style.display = "none";
    document.body.appendChild(probeEl);

    let scanner = null;
    try {
        const fileToScan =
            blob instanceof File
                ? blob
                : new File([blob], "aadhaar-enhanced.png", { type: blob.type || "image/png" });
        scanner = new window.Html5Qrcode(tempId, { verbose: false });
        const decoded = await scanner.scanFileV2(fileToScan, false);
        if (decoded && decoded.decodedText && decoded.decodedText.trim()) {
            return decoded.decodedText.trim();
        }
    } catch {
        // not detected
    } finally {
        try {
            if (scanner && typeof scanner.clear === "function") {
                scanner.clear();
            }
        } catch {
            // ignore
        }
        probeEl.remove();
    }
    return null;
}

function imageDataToBlob(imageData) {
    return new Promise((resolve) => {
        const c = document.createElement("canvas");
        c.width = imageData.width;
        c.height = imageData.height;
        c.getContext("2d").putImageData(imageData, 0, 0);
        c.toBlob((blob) => resolve(blob), "image/png");
    });
}

/**
 * Decodes a single live camera `ImageData` frame using `zxing-wasm` (primary)
 * with rotating Xerox enhancement passes + `jsQR` fallback.
 *
 * `xeroxPass` values (cycled automatically across frames for live Xerox scanning):
 * - 0: Raw frame (`LocalAverage`)
 * - 1: Contrast stretch + unsharp mask (`LocalAverage`, `tryDenoise: true`)
 * - 2: Anti-toner-bleed bright-bias (`GlobalHistogram` & `LocalAverage`)
 * - 3: Integral-image adaptive local threshold (`FixedThreshold` + `jsQR`)
 *
 * @param {ImageData} imageData
 * @param {{ xeroxPass?: number, allowJsQrFallback?: boolean }} [options]
 * @returns {Promise<{ text: string, engine: string } | null>}
 */
export async function decodeQrFromImageData(imageData, options = {}) {
    const { xeroxPass = 0, allowJsQrFallback = true } = options;

    let workingData = imageData;
    let binarizer = "LocalAverage";
    let tryDenoise = false;
    let passTag = "";

    if (xeroxPass === 1) {
        workingData = enhanceContrastAndSharpen(imageData, { gamma: 1.15, sharpen: 1.5 });
        tryDenoise = true;
        passTag = " (contrast)";
    } else if (xeroxPass === 2) {
        workingData = enhanceAntiTonerBleed(imageData);
        binarizer = "GlobalHistogram";
        tryDenoise = true;
        passTag = " (xerox-debleed)";
    } else if (xeroxPass === 3) {
        workingData = adaptiveLocalThreshold(imageData, { offset: 7 });
        binarizer = "FixedThreshold";
        passTag = " (xerox-adaptive)";
    }

    const zxingText = await runZxingOnInput(workingData, { binarizer, tryDenoise });
    if (zxingText) {
        return { text: zxingText, engine: `zxing-wasm${passTag}` };
    }

    // Secondary fast binarizer try on anti-toner-bleed pass
    if (xeroxPass === 2) {
        const zxingLocal = await runZxingOnInput(workingData, {
            binarizer: "LocalAverage",
            tryDenoise: false,
        });
        if (zxingLocal) {
            return { text: zxingLocal, engine: "zxing-wasm (xerox-debleed)" };
        }
    }

    if (allowJsQrFallback) {
        const jsQrText = runJsQrOnImageData(workingData);
        if (jsQrText) {
            return { text: jsQrText, engine: `jsQR${passTag}` };
        }
    }

    return null;
}

/**
 * Exhaustive multi-pass Xerox Deep-Scan over a single `ImageData` region.
 * Tests raw, contrast-sharpened, anti-toner-bleed, and dual adaptive-threshold
 * (dark-xerox and light-xerox bias) variants across `zxing-wasm` and `jsQR`.
 *
 * @param {ImageData} regionData
 * @returns {Promise<{ text: string, engine: string } | null>}
 */
async function deepScanImageData(regionData) {
    // 1. Raw with LocalAverage + GlobalHistogram
    let text = await runZxingOnInput(regionData, { binarizer: "LocalAverage", tryDenoise: false });
    if (text) return { text, engine: "zxing-wasm" };

    text = await runZxingOnInput(regionData, { binarizer: "GlobalHistogram", tryDenoise: true });
    if (text) return { text, engine: "zxing-wasm (histogram)" };

    // 2. Contrast-stretched + sharpened (faded grey Xerox)
    const sharpened = enhanceContrastAndSharpen(regionData, { gamma: 1.15, sharpen: 1.6 });
    text = await runZxingOnInput(sharpened, { binarizer: "LocalAverage", tryDenoise: true });
    if (text) return { text, engine: "zxing-wasm (xerox-sharpen)" };

    text = await runZxingOnInput(sharpened, { binarizer: "GlobalHistogram", tryDenoise: false });
    if (text) return { text, engine: "zxing-wasm (xerox-sharpen)" };

    // 3. Anti-toner-bleed (dark photocopier dot gain clogging white gaps)
    const debleed = enhanceAntiTonerBleed(regionData);
    text = await runZxingOnInput(debleed, { binarizer: "LocalAverage", tryDenoise: true });
    if (text) return { text, engine: "zxing-wasm (xerox-debleed)" };

    text = await runZxingOnInput(debleed, { binarizer: "GlobalHistogram", tryDenoise: false });
    if (text) return { text, engine: "zxing-wasm (xerox-debleed)" };

    // 4. Local adaptive threshold — dark-xerox bias (+8) and faint-xerox bias (+2)
    const adaptiveDark = adaptiveLocalThreshold(regionData, { offset: 8 });
    text = await runZxingOnInput(adaptiveDark, { binarizer: "FixedThreshold", tryDenoise: false });
    if (text) return { text, engine: "zxing-wasm (xerox-adaptive)" };

    const jsQrDark = runJsQrOnImageData(adaptiveDark);
    if (jsQrDark) return { text: jsQrDark, engine: "jsQR (xerox-adaptive)" };

    const adaptiveLight = adaptiveLocalThreshold(regionData, { offset: 2 });
    text = await runZxingOnInput(adaptiveLight, { binarizer: "FixedThreshold", tryDenoise: false });
    if (text) return { text, engine: "zxing-wasm (xerox-faint)" };

    const jsQrLight = runJsQrOnImageData(adaptiveLight);
    if (jsQrLight) return { text: jsQrLight, engine: "jsQR (xerox-faint)" };

    // 5. jsQR on sharpened & debleed variants
    const jsQrSharp = runJsQrOnImageData(sharpened) || runJsQrOnImageData(debleed);
    if (jsQrSharp) return { text: jsQrSharp, engine: "jsQR (xerox)" };

    return null;
}

/**
 * Full Xerox-ready Deep Scan for uploaded photos OR captured still frames.
 * Combines:
 *   1. Direct `zxing-wasm` on full-res original Blob
 *   2. Smart multi-region scanning (full, center, halves, quadrants — for full-page Xerox scans)
 *      with Xerox contrast/sharpen, anti-toner-bleed, and local adaptive thresholding
 *   3. `mebjas/html5-qrcode` fallback on both original Blob and enhanced Xerox PNG
 *
 * @param {File | Blob} file
 * @param {HTMLCanvasElement} canvas
 * @param {(stepMsg: string) => void} [onProgress]
 * @returns {Promise<{ text: string, engine: string } | null>}
 */
export async function decodeQrFromFile(file, canvas, onProgress = () => {}) {
    await initZxingWasm();

    // Pass 1: Fast native Blob decode via zxing-wasm
    onProgress("Scanning original image (zxing-wasm)...");
    const directText = await runZxingOnInput(file, { binarizer: "LocalAverage", tryDenoise: true });
    if (directText) {
        return { text: directText, engine: "zxing-wasm" };
    }

    // Pass 2: Rasterize onto canvas for Xerox enhancement + smart subregion scanning
    const loaded = await new Promise((resolve) => {
        const img = new window.Image();
        const url = URL.createObjectURL(file);
        img.onload = () => {
            try {
                // Keep high resolution up to 3200px longest side for full-page A4 Xerox & 50-100MP camera stills
                const maxEdge = 3200;
                const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth, img.naturalHeight));
                canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
                const ctx = canvas.getContext("2d", { willReadFrequently: true });
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(true);
            } catch {
                resolve(false);
            } finally {
                URL.revokeObjectURL(url);
            }
        };
        img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve(false);
        };
        img.src = url;
    });

    if (loaded) {
        const regions = buildSmartRegions(canvas);
        for (let i = 0; i < regions.length; i++) {
            const r = regions[i];
            onProgress(`Xerox deep-scan (${i + 1}/${regions.length}: ${r.label})...`);
            const regionData = cropCanvasToImageData(canvas, r.sx, r.sy, r.sw, r.sh, {
                minDim: r.upscale ? 1200 : 0,
                maxDim: 1920,
            });
            if (!regionData) continue;

            const found = await deepScanImageData(regionData);
            if (found) {
                return {
                    text: found.text,
                    engine: r.label === "full" ? found.engine : `${found.engine} [${r.label}]`,
                };
            }
        }
    }

    // Pass 3: mebjas/html5-qrcode fallback on original image AND contrast-enhanced Xerox image
    if (isHtml5QrcodeReady()) {
        onProgress("Trying html5-qrcode fallback...");
        const html5Direct = await runHtml5QrOnBlob(file);
        if (html5Direct) {
            return { text: html5Direct, engine: "html5-qrcode" };
        }

        if (loaded) {
            const fullData = cropCanvasToImageData(canvas, 0, 0, canvas.width, canvas.height, {
                maxDim: 1800,
            });
            if (fullData) {
                const enhancedBlob = await imageDataToBlob(enhanceAntiTonerBleed(fullData));
                if (enhancedBlob) {
                    const html5Enhanced = await runHtml5QrOnBlob(enhancedBlob);
                    if (html5Enhanced) {
                        return { text: html5Enhanced, engine: "html5-qrcode (xerox)" };
                    }
                }
            }
        }
    }

    return null;
}
