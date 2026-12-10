/**
 * @module utils/format
 * @description Formatting and ERP payload helpers for Aadhaar card display & check-in transfer.
 */
import { bytesToBase64 } from "./bytes.js";

/**
 * Formats a raw Aadhaar number (or last-4 suffix) into `"XXXX XXXX ####"`.
 *
 * @param {string} aadhaarNumber
 * @returns {string}
 */
export function formatAadhaarNumber(aadhaarNumber) {
    const clean = String(aadhaarNumber || "").replace(/\D/g, "");
    const last4 = clean.length >= 4 ? clean.slice(-4) : "????";
    return `XXXX XXXX ${last4}`;
}

/**
 * Normalizes Aadhaar date strings (`DD-MM-YYYY`, `DD/MM/YYYY`, `YYYY-MM-DD`, or `YYYY`)
 * into standard ISO `YYYY-MM-DD` for HTML5 date inputs and ERP SQL DATE columns.
 *
 * @param {string | null | undefined} dateStr
 * @returns {string | null}
 */
export function normalizeDobIso(dateStr) {
    if (!dateStr || typeof dateStr !== "string") return null;
    const clean = dateStr.trim();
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

/**
 * Extracts the embedded comment string from a JPEG 2000 codestream.
 *
 * @param {Uint8Array} bytes
 * @returns {string | null}
 */
export function extractComment(bytes) {
    if (!bytes || bytes.length < 5) return null;
    for (let i = 0; i < bytes.length - 4; i++) {
        if (bytes[i] === 0xff && bytes[i + 1] === 0x64) {
            const len = (bytes[i + 2] << 8) | bytes[i + 3];
            return new TextDecoder()
                .decode(bytes.slice(i + 6, i + 2 + len))
                .replace(/\0/g, "");
        }
    }
    return null;
}

/**
 * Transforms decoded Aadhaar data into a clean, normalized JSON payload for
 * `POST /api/patient-checkin` and PHP ERP registration auto-fill.
 *
 * Includes BOTH:
 * - `photoBase64` / `photo_jpeg_base64`: browser-decoded standard JPEG data URL
 * - `photo_jp2_base64`: raw JPEG 2000 Base64 for server-side PHP Imagick conversion
 *
 * @param {import("../modules/aadhaar.js").AadhaarData} userData
 * @param {string | null} [photoBase64=null]
 * @param {string | null} [rawQr=null]
 * @param {{ deskId?: string | null, engine?: string | null }} [extra={}]
 * @returns {Record<string, any>}
 */
export function formatAadhaarJson(userData, photoBase64 = null, rawQr = null, extra = {}) {
    const cleanUid = String(userData.aadhaar_num || "").replace(/\D/g, "");
    const formattedAadhaar = formatAadhaarNumber(cleanUid);
    const last4 = cleanUid.length >= 4 ? cleanUid.slice(-4) : null;
    const photoJp2Base64 = userData.imageBytes ? bytesToBase64(userData.imageBytes) : null;

    const fullAddress = [
        userData.careof,
        userData.house,
        userData.street,
        userData.landmark,
        userData.location,
        userData.vtc,
        userData.postoffice,
        userData.subdistrict,
        userData.district,
        userData.state,
        userData.pincode,
    ]
        .filter(Boolean)
        .join(", ");

    const genderLabel =
        userData.gender === "M"
            ? "Male"
            : userData.gender === "F"
              ? "Female"
              : userData.gender || null;

    return {
        desk_id: extra.deskId || null,
        qr_format: userData.qr_format || "secure-qr",
        scanner_engine: extra.engine || null,
        aadhaarNumber: formattedAadhaar,
        aadhaarLast4: last4,
        name: userData.name || null,
        dob: normalizeDobIso(userData.dob),
        dob_raw: userData.dob || null,
        gender: genderLabel,
        careof: userData.careof || null,
        mobileLast4: userData.last_4_digits_mobile_no || null,
        mobileRegistered: Boolean(userData.mobile_registered),
        mobileHash: userData.mobile_hash || null,
        email: userData.email || null,
        emailRegistered: Boolean(userData.email_registered),
        emailHash: userData.email_hash || null,
        address: {
            careof: userData.careof || null,
            house: userData.house || null,
            street: userData.street || null,
            landmark: userData.landmark || null,
            location: userData.location || null,
            vtc: userData.vtc || null,
            postoffice: userData.postoffice || null,
            subdistrict: userData.subdistrict || null,
            district: userData.district || null,
            state: userData.state || null,
            pincode: userData.pincode || null,
            full: fullAddress || null,
        },
        metadata: {
            referenceId: userData.referenceid || null,
            referenceDate:
                userData.reference_date instanceof Date &&
                !isNaN(userData.reference_date.getTime())
                    ? userData.reference_date.toISOString()
                    : null,
            version: userData.version || null,
            emailMobileStatus: userData.email_mobile_status || null,
        },
        photoBase64: photoBase64 || null,
        photo_jpeg_base64: photoBase64 || null,
        photo_jp2_base64: photoJp2Base64,
        rawQr: rawQr || null,
    };
}
