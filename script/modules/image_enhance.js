/**
 * @module modules/image_enhance
 * @description Fast, pure-JS image preprocessing pipeline tailored specifically
 * for low-contrast, toner-bled, halftone-speckled, or unevenly lit Xerox
 * photocopies of dense Aadhaar Secure QR codes.
 *
 * All operations run in O(N) time directly on `ImageData` buffers so they work
 * both in real-time video loops and in deep-scan / uploaded-photo passes.
 */

/**
 * Converts an RGBA `ImageData` buffer to a grayscale `Uint8Array` (1 byte/pixel)
 * using Rec. 709 luma weights.
 *
 * @param {ImageData} imageData
 * @returns {Uint8Array}
 */
export function toGrayscale(imageData) {
    const { data, width, height } = imageData;
    const len = width * height;
    const gray = new Uint8Array(len);
    for (let i = 0, p = 0; i < len; i++, p += 4) {
        gray[i] = (data[p] * 54 + data[p + 1] * 183 + data[p + 2] * 19) >> 8;
    }
    return gray;
}

/**
 * Packs a 1-channel grayscale `Uint8Array` back into an RGBA `ImageData`.
 *
 * @param {Uint8Array} gray
 * @param {number} width
 * @param {number} height
 * @returns {ImageData}
 */
function grayToImageData(gray, width, height) {
    const out = new Uint8ClampedArray(width * height * 4);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        const v = gray[i];
        out[p] = v;
        out[p + 1] = v;
        out[p + 2] = v;
        out[p + 3] = 255;
    }
    return new ImageData(out, width, height);
}

/**
 * Percentile histogram contrast stretch + optional gamma + 3x3 unsharp mask.
 * Fixes faded grey Xerox photocopies where toner is dark grey (~75) and paper
 * is off-white (~190), while sharpening blurred QR module edges.
 *
 * @param {ImageData} imageData
 * @param {{ lowPct?: number, highPct?: number, gamma?: number, sharpen?: number }} [opts]
 * @returns {ImageData}
 */
export function enhanceContrastAndSharpen(imageData, opts = {}) {
    const { lowPct = 0.03, highPct = 0.97, gamma = 1.0, sharpen = 1.4 } = opts;
    const { width, height } = imageData;
    const gray = toGrayscale(imageData);
    const len = gray.length;

    // 1. Build histogram to find robust black/white endpoints
    const hist = new Uint32Array(256);
    for (let i = 0; i < len; i++) hist[gray[i]]++;

    const lowTarget = Math.floor(len * lowPct);
    const highTarget = Math.floor(len * highPct);

    let acc = 0;
    let minVal = 0;
    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= lowTarget) {
            minVal = v;
            break;
        }
    }

    acc = 0;
    let maxVal = 255;
    for (let v = 0; v < 256; v++) {
        acc += hist[v];
        if (acc >= highTarget) {
            maxVal = v;
            break;
        }
    }

    const span = Math.max(12, maxVal - minVal);

    // Precompute lookup table for contrast stretch + gamma
    const lut = new Uint8Array(256);
    for (let v = 0; v < 256; v++) {
        let norm = (v - minVal) / span;
        if (norm < 0) norm = 0;
        else if (norm > 1) norm = 1;
        if (gamma !== 1.0) {
            norm = Math.pow(norm, 1 / gamma);
        }
        lut[v] = Math.round(norm * 255);
    }

    const stretched = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        stretched[i] = lut[gray[i]];
    }

    if (sharpen <= 0 || width < 3 || height < 3) {
        return grayToImageData(stretched, width, height);
    }

    // 2. Fast 3x3 unsharp mask: out = center + sharpen * (center - boxMean3x3)
    const out = new Uint8Array(len);
    out.set(stretched);

    for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        const rowUp = row - width;
        const rowDn = row + width;
        for (let x = 1; x < width - 1; x++) {
            const idx = row + x;
            const mean =
                (stretched[rowUp + x - 1] +
                    stretched[rowUp + x] +
                    stretched[rowUp + x + 1] +
                    stretched[idx - 1] +
                    stretched[idx] +
                    stretched[idx + 1] +
                    stretched[rowDn + x - 1] +
                    stretched[rowDn + x] +
                    stretched[rowDn + x + 1]) /
                9;
            let val = stretched[idx] + sharpen * (stretched[idx] - mean);
            if (val < 0) val = 0;
            else if (val > 255) val = 255;
            out[idx] = val;
        }
    }

    return grayToImageData(out, width, height);
}

/**
 * Counteracts Xerox photocopier toner bleed (dot gain), where black QR squares
 * expand and choke off narrow white gaps between modules.
 * Combines a bright-biased contrast stretch with a gentle 3x3 white-expansion
 * blend so thin white channels reopen without erasing valid dark modules.
 *
 * @param {ImageData} imageData
 * @returns {ImageData}
 */
export function enhanceAntiTonerBleed(imageData) {
    const base = enhanceContrastAndSharpen(imageData, {
        lowPct: 0.05,
        highPct: 0.92,
        gamma: 1.55,
        sharpen: 1.6,
    });
    const { width, height, data } = base;
    if (width < 3 || height < 3) return base;

    const src = new Uint8Array(width * height);
    for (let i = 0, p = 0; i < src.length; i++, p += 4) {
        src[i] = data[p];
    }

    // Soft morphological erosion of dark toner (blending center with brightest 4-neighbor)
    const out = new Uint8Array(src.length);
    out.set(src);

    for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
            const idx = row + x;
            const c = src[idx];
            const max4 = Math.max(src[idx - 1], src[idx + 1], src[idx - width], src[idx + width]);
            // Push grey toner bleed toward white while keeping solid black cores dark
            out[idx] = Math.min(255, Math.round(c * 0.65 + max4 * 0.35));
        }
    }

    return grayToImageData(out, width, height);
}

/**
 * O(N) Integral-Image (Bradley / Sauvola-inspired) Local Adaptive Thresholding.
 * Eliminates uneven desk lighting, paper shadows, and grey Xerox background
 * haze by comparing each pixel against the local mean in a `(2r+1)x(2r+1)` window.
 *
 * @param {ImageData} imageData
 * @param {{ radius?: number, offset?: number }} [opts]
 * @returns {ImageData}
 */
export function adaptiveLocalThreshold(imageData, opts = {}) {
    const { width, height } = imageData;
    const radius = opts.radius ?? Math.max(8, Math.round(Math.min(width, height) / 28));
    // Positive offset biases toward white (helps dark/toner-bled Xerox copies);
    // negative offset biases toward black (helps very faint/washed-out Xerox copies).
    const offset = opts.offset ?? 6;

    const gray = toGrayscale(imageData);

    // Build summed-area table (1-indexed padded by 1 row & 1 col)
    const stride = width + 1;
    const IntegralArray = width * height > 15_000_000 ? Float64Array : Uint32Array;
    const integral = new IntegralArray((height + 1) * stride);

    for (let y = 1; y <= height; y++) {
        let rowSum = 0;
        const gRow = (y - 1) * width;
        const iRow = y * stride;
        const prevRow = iRow - stride;
        for (let x = 1; x <= width; x++) {
            rowSum += gray[gRow + (x - 1)];
            integral[iRow + x] = integral[prevRow + x] + rowSum;
        }
    }

    const bin = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
        const y1 = Math.max(0, y - radius);
        const y2 = Math.min(height - 1, y + radius);
        const row1 = y1 * stride;
        const row2 = (y2 + 1) * stride;
        const outRow = y * width;

        for (let x = 0; x < width; x++) {
            const x1 = Math.max(0, x - radius);
            const x2 = Math.min(width - 1, x + radius);
            const count = (x2 - x1 + 1) * (y2 - y1 + 1);
            const sum =
                integral[row2 + x2 + 1] -
                integral[row1 + x2 + 1] -
                integral[row2 + x1] +
                integral[row1 + x1];
            const localMean = sum / count;
            bin[outRow + x] = gray[outRow + x] > localMean - offset ? 255 : 0;
        }
    }

    return grayToImageData(bin, width, height);
}

/**
 * Extracts `ImageData` from a sub-rectangle of a source canvas, optionally
 * upscaling small crops (e.g. a distant QR on a full-page Xerox sheet) so
 * dense Aadhaar modules have enough pixels per module for decoding.
 *
 * @param {HTMLCanvasElement} sourceCanvas
 * @param {number} sx
 * @param {number} sy
 * @param {number} sw
 * @param {number} sh
 * @param {{ minDim?: number, maxDim?: number }} [opts]
 * @returns {ImageData | null}
 */
export function cropCanvasToImageData(sourceCanvas, sx, sy, sw, sh, opts = {}) {
    if (sw < 40 || sh < 40) return null;
    const { minDim = 0, maxDim = 1920 } = opts;

    let scale = 1;
    const longest = Math.max(sw, sh);
    const shortest = Math.min(sw, sh);
    if (minDim > 0 && shortest < minDim) {
        scale = Math.min(2.5, minDim / shortest);
    }
    if (longest * scale > maxDim) {
        scale = maxDim / longest;
    }

    const tw = Math.max(1, Math.round(sw * scale));
    const th = Math.max(1, Math.round(sh * scale));

    const off = document.createElement("canvas");
    off.width = tw;
    off.height = th;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, tw, th);
    return ctx.getImageData(0, 0, tw, th);
}

/**
 * Builds a prioritized list of smart sub-regions from a full uploaded photo or
 * full-page Xerox photocopy (where the Aadhaar QR may occupy only one corner
 * or half of the sheet).
 *
 * @param {HTMLCanvasElement} canvas
 * @returns {Array<{ label: string, sx: number, sy: number, sw: number, sh: number, upscale?: boolean }>}
 */
export function buildSmartRegions(canvas) {
    const w = canvas.width;
    const h = canvas.height;
    const regions = [
        // 1. Full image
        { label: "full", sx: 0, sy: 0, sw: w, sh: h },
        // 2. Center 70% crop (typical card framing)
        { label: "center", sx: Math.round(w * 0.15), sy: Math.round(h * 0.15), sw: Math.round(w * 0.7), sh: Math.round(h * 0.7), upscale: true },
        // 3. Right half (standard Aadhaar front/back card layout puts large QR on right)
        { label: "right-half", sx: Math.round(w * 0.42), sy: 0, sw: Math.round(w * 0.58), sh: h, upscale: true },
        // 4. Bottom half (portrait Aadhaar letter / PVC back puts large QR in lower half)
        { label: "bottom-half", sx: 0, sy: Math.round(h * 0.42), sw: w, sh: Math.round(h * 0.58), upscale: true },
        // 5. Left half (rotated/flipped Xerox sheet)
        { label: "left-half", sx: 0, sy: 0, sw: Math.round(w * 0.58), sh: h, upscale: true },
        // 6. Top half
        { label: "top-half", sx: 0, sy: 0, sw: w, sh: Math.round(h * 0.58), upscale: true },
        // 7. Four overlapping quadrants (full A4 Xerox sheet with card in one corner)
        { label: "top-right", sx: Math.round(w * 0.45), sy: 0, sw: Math.round(w * 0.55), sh: Math.round(h * 0.55), upscale: true },
        { label: "bottom-right", sx: Math.round(w * 0.45), sy: Math.round(h * 0.45), sw: Math.round(w * 0.55), sh: Math.round(h * 0.55), upscale: true },
        { label: "top-left", sx: 0, sy: 0, sw: Math.round(w * 0.55), sh: Math.round(h * 0.55), upscale: true },
        { label: "bottom-left", sx: 0, sy: Math.round(h * 0.45), sw: Math.round(w * 0.55), sh: Math.round(h * 0.55), upscale: true },
    ];
    return regions;
}
