/**
 * @module modules/jpeg_decoder
 * @description JPEG 2000 image decoding using the globally loaded `openjpeg`
 * Emscripten library. Converts Aadhaar JP2/J2K photos into standard browser-ready
 * JPEG data URLs so they display directly in Chrome/PHP/ERP <img> elements.
 */

function waitForOpenJpeg(timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
            if (typeof openjpeg === "function") {
                resolve();
                return;
            }
            if (Date.now() - start > timeoutMs) {
                reject(new Error("OpenJPEG library failed to load"));
                return;
            }
            setTimeout(tick, 50);
        };
        tick();
    });
}

/**
 * @typedef {Object} DecodedImage
 * @property {string} data   - JPEG data-URL (`"data:image/jpeg;base64,..."`) ready for <img> & ERP upload.
 * @property {string} mimeType - Output MIME type (`"image/jpeg"`).
 * @property {string} width  - CSS pixel width of the upscaled image.
 * @property {string} height - CSS pixel height of the upscaled image.
 */

/**
 * Decodes a raw JPEG 2000 codestream and returns a standard JPEG data-URL.
 *
 * @param {Uint8Array | null | undefined} imageBytes
 * @param {{ mimeType?: "image/jpeg" | "image/png", quality?: number }} [options]
 * @returns {Promise<DecodedImage | null>}
 */
export async function decodeJp2Image(imageBytes, options = {}) {
    if (!imageBytes || !imageBytes.length) {
        return null;
    }

    await waitForOpenJpeg();

    const arr = Array.from(imageBytes);
    const suffix =
        imageBytes[0] === 0xff && imageBytes[1] === 0x4f ? "j2k" : "jp2";

    const result = openjpeg(arr, suffix);
    if (!result || result.error) {
        throw new Error(result ? result.error : "openjpeg returned null");
    }

    const { width, height, data } = result;
    const offscreen = document.createElement("canvas");
    offscreen.width = width;
    offscreen.height = height;

    const ctx = offscreen.getContext("2d");
    const imgData = ctx.createImageData(width, height);
    const pixels = imgData.data;
    const plane = width * height;
    const isRgb = data.length >= plane * 3;

    for (let i = 0; i < plane; i++) {
        pixels[i * 4] = data[i];
        pixels[i * 4 + 1] = isRgb ? data[plane + i] : data[i];
        pixels[i * 4 + 2] = isRgb ? data[2 * plane + i] : data[i];
        pixels[i * 4 + 3] = 255;
    }

    ctx.putImageData(imgData, 0, 0);

    const mimeType = options.mimeType || "image/jpeg";
    const quality = options.quality ?? 0.92;
    const scale = Math.max(1, Math.min(6, Math.floor(460 / Math.max(width, height))));

    return {
        data: offscreen.toDataURL(mimeType, quality),
        mimeType,
        width: `${width * scale}px`,
        height: `${height * scale}px`,
    };
}
