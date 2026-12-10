/**
 * @module modules/aadhaar
 * @description In-browser Aadhaar QR decoder supporting BOTH:
 * 1. UIDAI Secure QR Code (V1/V2/V3/V4 — big-integer decimal -> pako gunzip ->
 *    0xFF delimited text fields + JP2 photo + SHA-256 email/mobile hashes + 256B RSA signature)
 * 2. Legacy XML QR Code (2015–2018 cards starting with `<?xml` or `<PrintLetterBarcodeData`)
 *
 * Note on UIDAI Privacy Spec:
 * Modern Secure QR codes NEVER store the plaintext email address or full 10-digit
 * mobile number. Instead, UIDAI appends 32-byte raw SHA-256 hashes right before
 * the 256-byte RSA signature (plus last 4 digits of mobile in V2+).
 */
import { decimalToBytes, gunzip } from "../utils/bytes.js";

const TEXT_DECODER = new TextDecoder("iso-8859-1");
const FIELD_DELIMITER = 0xff;
const JP2_START_MARKER = new Uint8Array([0xff, 0x4f, 0xff, 0x51]);
const JP2_END_MARKER = new Uint8Array([0xff, 0xd9]);
const GZIP_MAGIC = [0x1f, 0x8b];
const RSA_SIGNATURE_LEN = 256;
const SHA256_BYTE_LEN = 32;

function bytesToHex(bytes) {
    if (!bytes || !bytes.length) return null;
    let hex = "";
    for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
    }
    return hex;
}

function _findSubarrayIndex(arr, subArr, startIndex = 0) {
    outer: for (let i = startIndex; i <= arr.length - subArr.length; i++) {
        for (let j = 0; j < subArr.length; j++) {
            if (arr[i + j] !== subArr[j]) {
                continue outer;
            }
        }
        return i;
    }
    return -1;
}

function _getDetailsCol(bytes) {
    const details = [
        "email_mobile_status",
        "referenceid",
        "name",
        "dob",
        "gender",
        "careof",
        "district",
        "landmark",
        "house",
        "location",
        "pincode",
        "postoffice",
        "state",
        "street",
        "subdistrict",
        "vtc",
    ];

    const firstTwo = TEXT_DECODER.decode(bytes.slice(0, 2));
    if (firstTwo[0] === "V" && /\d/.test(firstTwo[1] ?? "")) {
        details.unshift("version");
        details.push("last_4_digits_mobile_no");
    }

    return details;
}

function _findImageInfo(bytes, searchStart = 0) {
    const jp2Start = _findSubarrayIndex(bytes, JP2_START_MARKER, searchStart);
    if (jp2Start === -1) return null;

    const jp2End = _findSubarrayIndex(bytes, JP2_END_MARKER, jp2Start);
    return {
        start: jp2Start,
        end: jp2End > -1 ? jp2End + 2 : bytes.length,
    };
}

function parseTimestamp(ts) {
    if (typeof ts !== "string" || ts.length < 14 || !/^\d+$/.test(ts)) {
        return null;
    }
    const ms = ts.length >= 17 ? Number(ts.slice(14, 17)) : 0;
    const date = new Date(
        Number(ts.slice(0, 4)),
        Number(ts.slice(4, 6)) - 1,
        Number(ts.slice(6, 8)),
        Number(ts.slice(8, 10)),
        Number(ts.slice(10, 12)),
        Number(ts.slice(12, 14)),
        ms
    );
    return isNaN(date.getTime()) ? null : date;
}

/**
 * Parses ONLY the expected 0xFF-delimited text fields from the start of the
 * decompressed payload so binary photo/hash/signature bytes are never misread
 * as ISO-8859-1 text.
 *
 * @param {Uint8Array} decompressedBytes
 * @returns {{ data: Record<string, any>, textSectionEnd: number }}
 */
function _parseTextFields(decompressedBytes) {
    const fieldNames = _getDetailsCol(decompressedBytes);
    const data = {};

    let cursor = 0;
    for (let i = 0; i < fieldNames.length; i++) {
        let nextDelim = -1;
        for (let p = cursor; p < decompressedBytes.length; p++) {
            if (decompressedBytes[p] === FIELD_DELIMITER) {
                nextDelim = p;
                break;
            }
        }

        const end = nextDelim === -1 ? decompressedBytes.length : nextDelim;
        data[fieldNames[i]] = TEXT_DECODER.decode(decompressedBytes.slice(cursor, end)).trim();

        if (nextDelim === -1) {
            cursor = decompressedBytes.length;
            break;
        }
        cursor = nextDelim + 1;
    }

    const ref = data.referenceid ?? "";
    data.aadhaar_num = ref.slice(0, 4);
    data.referenceid = ref.slice(4);
    data.reference_date = parseTimestamp(ref.slice(4));

    const EMAIL_MOBILE_STATUS = {
        0: "none",
        1: "email",
        2: "mobile",
        3: "both",
    };
    const statusCode = Number.parseInt(data.email_mobile_status ?? "", 10);
    data.email_mobile_status = EMAIL_MOBILE_STATUS[statusCode] ?? "none";
    data.email_registered = statusCode === 1 || statusCode === 3;
    data.mobile_registered = statusCode === 2 || statusCode === 3;

    // UIDAI Secure QR never stores plaintext email (only a 32-byte SHA-256 hash)
    data.email = null;

    return { data, textSectionEnd: cursor };
}

/**
 * Extracts the 32-byte SHA-256 email/mobile hashes located immediately before
 * the trailing 256-byte RSA digital signature in UIDAI Secure QR payloads.
 *
 * Layout from end of `decompressedBytes`:
 * - [N - 256 .. N]              : 256-byte RSA-2048 signature
 * - status = 2 (mobile)         : [N - 288 .. N - 256] = mobile_hash (32B)
 * - status = 1 (email)          : [N - 288 .. N - 256] = email_hash (32B)
 * - status = 3 (both)           : [N - 288 .. N - 256] = mobile_hash (32B),
 *                                 [N - 320 .. N - 288] = email_hash (32B)
 *
 * @param {Uint8Array} decompressedBytes
 * @param {"none" | "email" | "mobile" | "both"} status
 * @returns {{ email_hash: string | null, mobile_hash: string | null, binaryTailStart: number }}
 */
function _extractContactHashes(decompressedBytes, status) {
    const sigStart = decompressedBytes.length - RSA_SIGNATURE_LEN;
    if (sigStart < 0) {
        return { email_hash: null, mobile_hash: null, binaryTailStart: decompressedBytes.length };
    }

    let cursor = sigStart;
    let mobile_hash = null;
    let email_hash = null;

    if ((status === "mobile" || status === "both") && cursor >= SHA256_BYTE_LEN) {
        mobile_hash = bytesToHex(decompressedBytes.slice(cursor - SHA256_BYTE_LEN, cursor));
        cursor -= SHA256_BYTE_LEN;
    }

    if ((status === "email" || status === "both") && cursor >= SHA256_BYTE_LEN) {
        email_hash = bytesToHex(decompressedBytes.slice(cursor - SHA256_BYTE_LEN, cursor));
        cursor -= SHA256_BYTE_LEN;
    }

    return { email_hash, mobile_hash, binaryTailStart: cursor };
}

/**
 * Verifies a user-supplied plaintext email or 10-digit mobile number against
 * the UIDAI Secure QR SHA-256 hash offline in the browser.
 *
 * Per UIDAI spec, SHA-256 is applied `N` times where `N` is the last digit of
 * the Aadhaar number (or 1 if the last digit is 0 or 1).
 *
 * @param {string} plainValue - Candidate email or 10-digit mobile number.
 * @param {string} expectedHexHash - 64-character hex hash from the QR code.
 * @param {string} aadhaarLast4 - Last 4 digits of Aadhaar number.
 * @returns {Promise<boolean>}
 */
export async function verifyAadhaarContactHash(plainValue, expectedHexHash, aadhaarLast4) {
    if (!plainValue || !expectedHexHash || !crypto?.subtle) return false;
    const cleanLast4 = String(aadhaarLast4 || "").replace(/\D/g, "");
    const lastDigit = Number(cleanLast4.slice(-1));
    const iterations = !isNaN(lastDigit) && lastDigit > 1 ? lastDigit : 1;

    let current = new TextEncoder().encode(plainValue.trim());
    for (let i = 0; i < iterations; i++) {
        const digest = await crypto.subtle.digest("SHA-256", current);
        current = new Uint8Array(digest);
        if (i < iterations - 1) {
            // Subsequent rounds hash the lowercase hex string per UIDAI Java/Python reference
            current = new TextEncoder().encode(bytesToHex(current));
        }
    }

    return bytesToHex(current) === expectedHexHash.toLowerCase();
}

/**
 * Parses legacy 2015–2018 Aadhaar XML QR payloads using the browser's `DOMParser`.
 *
 * @param {string} xmlString
 */
export function decodeLegacyXmlAadhaarQR(xmlString) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlString.trim(), "application/xml");

    if (doc.querySelector("parsererror")) {
        throw new Error("Invalid Legacy Aadhaar XML QR payload");
    }

    const el = doc.querySelector("PrintLetterBarcodeData") || doc.documentElement;
    if (!el) {
        throw new Error("Missing PrintLetterBarcodeData element in Aadhaar XML");
    }

    const attr = (key) => (el.getAttribute(key) || "").trim();
    const uid = attr("uid");
    const rawGender = attr("gender").toUpperCase();
    const gender =
        rawGender === "MALE" || rawGender === "M"
            ? "M"
            : rawGender === "FEMALE" || rawGender === "F"
              ? "F"
              : rawGender || "";

    const dob = attr("dob") || attr("yob");
    const careof = attr("co") || attr("gname");

    return {
        qr_format: "legacy-xml",
        version: "Legacy XML",
        email_mobile_status: "none",
        email_registered: false,
        mobile_registered: false,
        email_hash: null,
        mobile_hash: null,
        referenceid: "",
        reference_date: null,
        aadhaar_num: uid,
        name: attr("name"),
        dob,
        gender,
        careof,
        house: attr("house"),
        street: attr("street"),
        landmark: attr("lm"),
        location: attr("loc"),
        vtc: attr("vtc"),
        postoffice: attr("po"),
        subdistrict: attr("subdist"),
        district: attr("dist"),
        state: attr("state"),
        pincode: attr("pc"),
        last_4_digits_mobile_no: "",
        email: null,
        imageBytes: null,
    };
}

/**
 * Decodes either a modern UIDAI Secure QR payload (base-10 gzipped binary)
 * or a legacy 2015–2018 plain XML Aadhaar QR payload.
 *
 * @param {string} rawText
 */
export async function decodeAadhaarQR(rawText) {
    if (typeof rawText !== "string" || rawText.trim() === "") {
        throw new TypeError("Aadhaar QR payload must be a non-empty string");
    }

    const trimmed = rawText.trim();

    if (trimmed.startsWith("<?xml") || trimmed.startsWith("<PrintLetterBarcodeData")) {
        return decodeLegacyXmlAadhaarQR(trimmed);
    }

    const gzipBytes = decimalToBytes(trimmed);

    if (gzipBytes[0] !== GZIP_MAGIC[0] || gzipBytes[1] !== GZIP_MAGIC[1]) {
        throw new Error("Payload is neither Legacy XML nor a valid UIDAI Secure QR (missing gzip header)");
    }

    const decompressedBytes = await gunzip(gzipBytes);

    // 1. Parse strictly the 0xFF-delimited text fields first
    const { data, textSectionEnd } = _parseTextFields(decompressedBytes);

    // 2. Extract 32-byte SHA-256 email/mobile hashes before the 256-byte RSA signature
    const { email_hash, mobile_hash, binaryTailStart } = _extractContactHashes(
        decompressedBytes,
        data.email_mobile_status
    );

    // 3. Extract embedded JPEG 2000 photo between text fields and hashes/signature
    const imageInfo = _findImageInfo(decompressedBytes, textSectionEnd);
    let imageBytes = null;
    if (imageInfo) {
        const clampedEnd = Math.min(imageInfo.end, binaryTailStart);
        if (clampedEnd > imageInfo.start) {
            imageBytes = decompressedBytes.slice(imageInfo.start, clampedEnd);
        }
    }

    return {
        qr_format: "secure-qr",
        ...data,
        email_hash,
        mobile_hash,
        imageBytes,
    };
}
