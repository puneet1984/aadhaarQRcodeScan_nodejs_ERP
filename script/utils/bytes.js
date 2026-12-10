/**
 * @module utils/bytes
 * @description Low-level binary utilities for converting, decompressing (via pako
 * with DecompressionStream fallback), and Base64-encoding Aadhaar QR byte streams.
 */

import { inflate } from "/vendor/pako/pako_inflate.esm.min.mjs";

/**
 * Converts a base-10 decimal string into a raw `Uint8Array` of bytes.
 *
 * @param {string} decStr - Decimal-encoded byte string.
 * @returns {Uint8Array}
 */
export function decimalToBytes(decStr) {
    const clean = decStr.trim();
    if (!/^\d+$/.test(clean)) {
        throw new Error("Secure QR payload must contain only base-10 digits");
    }

    const n = BigInt(clean);
    let hex = n.toString(16);
    if (hex.length % 2) hex = "0" + hex;

    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
}

/**
 * Decompresses a gzip/zlib-compressed `Uint8Array` in-browser using `pako`,
 * falling back to the native Web `DecompressionStream` API if needed.
 *
 * @param {Uint8Array} uint8 - Compressed input bytes (gzip magic `1F 8B`).
 * @returns {Promise<Uint8Array>}
 */
export async function gunzip(uint8) {
    try {
        const inflated = inflate(uint8);
        if (inflated && inflated.length > 0) {
            return inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated);
        }
    } catch (pakoErr) {
        if (typeof DecompressionStream === "undefined") {
            throw pakoErr;
        }
    }

    const ds = new DecompressionStream("gzip");
    const writer = ds.writable.getWriter();
    const reader = ds.readable.getReader();
    writer.write(uint8);
    writer.close();

    const chunks = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
    }

    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
        out.set(c, offset);
        offset += c.length;
    }
    return out;
}

/**
 * Encodes a `Uint8Array` to a standard Base64 string without call-stack limits.
 * Useful for passing raw `photo_jp2_base64` bytes to a PHP Imagick ERP endpoint.
 *
 * @param {Uint8Array | null | undefined} bytes
 * @returns {string | null}
 */
export function bytesToBase64(bytes) {
    if (!bytes || !bytes.length) return null;
    const chunkSize = 0x8000;
    let binary = "";
    for (let i = 0; i < bytes.length; i += chunkSize) {
        const chunk = bytes.subarray(i, i + chunkSize);
        binary += String.fromCharCode(...chunk);
    }
    return btoa(binary);
}
