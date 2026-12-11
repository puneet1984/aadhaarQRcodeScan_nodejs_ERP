# ERP API Integration & Implementation Reference

This file is a drop-in implementation reference for connecting any external **PHP** or **Node.js** ERP application to the **Aadhaar Intake API** so receptionists can scan patient Aadhaar cards on a mobile phone and auto-fill patient registration screens.

---

## 1. Production Deployment & Configuration Checklist

Configure the Aadhaar Intake service with these environment variables (see `.env.example`):

```env
PORT=3001
NODE_ENV=production
API_KEY=<generate-a-strong-random-secret>

# Pure API-only mode (disables desktop UI and /demo):
DISABLE_FRONTEND_UI=true

# Set to "true" if receptionists scan using this server's mobile camera page
# via the signed QR URL returned by GET /api/session:
ALLOW_MOBILE_SCANNER_ONLY=true

# Explicit origin(s) of your ERP web app for browser EventSource (SSE) calls
# (Wildcard "*" is disabled automatically when API_KEY is enforced):
ALLOWED_ORIGINS=https://erp.yourhospital.com

# Optional explicit public origin (public domains auto-default to https://):
PUBLIC_BASE_URL=https://scanner.yourhospital.com
```

> **Authentication behavior**:
> - **Testing (`NODE_ENV=development`, `API_KEY` empty)**: API key is optional.
> - **Production (`NODE_ENV=production`)**: `API_KEY` is mandatory (returns `503` if unset on the server, `401` if missing/invalid).
> - **Security boundary**: Send `API_KEY` **only from your PHP or Node.js backend**. Never expose `API_KEY` in browser code or mobile links. `/api/session` returns a short-lived (10-minute) session-scoped `session_token` already embedded in the mobile, QR, and SSE URLs.

---

## 2. API Reference

Base URL: `https://<SCANNER_HOST>`

| Endpoint | Method | Auth | Purpose |
|---|---|---|---|
| `/api/health` | `GET` | Public | Verify service mode (`api-only` / `full`) and auth status. |
| `/api/session` | `GET` | `X-API-Key` or `Authorization: Bearer` | Auto-generates a unique random 10-digit numeric `session_id` (e.g. `4829105736`) so concurrent devices never collide, and returns signed mobile, QR (`qr_url` & inline `qr_data_url`), SSE, and polling URLs. |
| `/api/qr?text=<URL>&token=<TOKEN>` | `GET` | `API_KEY` or session `token` | Returns a `260x260` PNG QR image (`Content-Type: image/png`). |
| `/api/patient-checkin?session_id=<ID>` | `POST` | `API_KEY` or `X-Session-Token` | Stages decoded patient Aadhaar JSON for `session_id` (10-minute TTL) and pushes to active SSE listeners (`desk` alias also accepted). |
| `/api/patient-checkin?session_id=<ID>` | `GET` | `API_KEY` or `X-Session-Token` | Polls staged record (`status: "waiting"` or `status: "ready"`). Consumes and deletes the record on read unless `&peek=1` is passed. |
| `/api/patient-checkin/stream?session_id=<ID>&token=<TOKEN>` | `GET` | `API_KEY` or session `token` | Server-Sent Events (`text/event-stream`) pushing `event: checkin` immediately when a phone scans a card. |

### `GET /api/session` Response (`200 OK`)

```json
{
  "session_id": "4829105736",
  "desk_id": "4829105736",
  "session_token": "<10-min-session-token>",
  "mobile_url": "https://<SCANNER_HOST>/?desk=4829105736&mode=mobile&token=...",
  "mobile_autosend_url": "https://<SCANNER_HOST>/?desk=4829105736&mode=mobile&autosend=1&token=...",
  "qr_url": "https://<SCANNER_HOST>/api/qr?text=...&token=...",
  "qr_autosend_url": "https://<SCANNER_HOST>/api/qr?text=...&token=...",
  "qr_data_url": "data:image/png;base64,...",
  "qr_autosend_data_url": "data:image/png;base64,...",
  "poll_url": "https://<SCANNER_HOST>/api/patient-checkin?desk=4829105736",
  "stream_url": "https://<SCANNER_HOST>/api/patient-checkin/stream?desk=4829105736&token=...",
  "ttl_seconds": 600
}
```

> **Tip**: Prefer `qr_autosend_data_url` in your `<img>` tag to render the pairing QR immediately without a second HTTP request through your reverse proxy.

### `GET /api/patient-checkin?session_id=4829105736` Response (`200 OK` when scanned)

```json
{
  "status": "ready",
  "session_id": "4829105736",
  "desk_id": "4829105736",
  "message": "Patient Aadhaar record ready for ERP auto-fill.",
  "data": {
    "desk_id": "4829105736",
    "qr_format": "secure-qr",
    "scanner_engine": "zxing-wasm",
    "aadhaarNumber": "XXXX XXXX 1234",
    "aadhaarLast4": "1234",
    "name": "Ramesh Kumar",
    "dob": "1990-05-14",
    "dob_raw": "14-05-1990",
    "gender": "Male",
    "careof": "S/O: Suresh Kumar",
    "mobileLast4": "7890",
    "mobileRegistered": true,
    "mobileHash": "a3f5...64-char-sha256-hex...",
    "email": null,
    "emailRegistered": true,
    "emailHash": null,
    "address": {
      "careof": "S/O: Suresh Kumar",
      "house": "12",
      "street": "MG Road",
      "landmark": null,
      "location": "Sector 4",
      "vtc": "Indore",
      "postoffice": "Indore GPO",
      "subdistrict": "Indore",
      "district": "Indore",
      "state": "Madhya Pradesh",
      "pincode": "452001",
      "full": "S/O: Suresh Kumar, 12, MG Road, Sector 4, Indore, Indore GPO, Indore, Madhya Pradesh, 452001"
    },
    "photo_jpeg_base64": "data:image/jpeg;base64,...",
    "photo_jp2_base64": "..."
  }
}
```

### Error Status Codes

| Status | Meaning |
|---|---|
| `400` | Missing or invalid `desk_id` (must be 1–64 chars: `a-zA-Z0-9_-`). |
| `401` | Missing/invalid `X-API-Key`, `Authorization: Bearer`, or expired/mismatched desk `token`. |
| `404` | Frontend UI route requested while `DISABLE_FRONTEND_UI=true`. |
| `422` | Empty or malformed JSON body sent to `POST /api/patient-checkin`. |
| `503` | Server running in `production` mode without `API_KEY` configured. |

---

## 3. PHP ERP Implementation (Drop-In)

### A. Reusable PHP API Client (`AadhaarIntakeClient.php`)

```php
<?php
declare(strict_types=1);

class AadhaarIntakeClient
{
    private string $baseUrl;
    private string $apiKey;
    private int $timeoutSeconds;

    public function __construct(string $baseUrl, string $apiKey = '', int $timeoutSeconds = 10)
    {
        $this->baseUrl = rtrim($baseUrl, '/');
        $this->apiKey = trim($apiKey);
        $this->timeoutSeconds = $timeoutSeconds;
    }

    /**
     * Request a paired desk session (QR URL, mobile URL, SSE stream URL, poll URL).
     * Omit $deskId to auto-generate a unique one-time session ID.
     */
    public function createSession(?string $deskId = null): array
    {
        $query = $deskId ? ('?desk=' . rawurlencode($this->sanitizeDeskId($deskId))) : '';
        return $this->requestJson('GET', '/api/session' . $query);
    }

    /**
     * Poll for a scanned patient record.
     * Consumes and removes the staged record once read unless $peek = true.
     * Returns null if still waiting.
     */
    public function pollCheckin(string $deskId, bool $peek = false): ?array
    {
        $desk = $this->sanitizeDeskId($deskId);
        $qs = http_build_query([
            'desk' => $desk,
            'peek' => $peek ? '1' : '0',
        ]);
        $res = $this->requestJson('GET', '/api/patient-checkin?' . $qs);

        if (($res['status'] ?? '') === 'ready' && is_array($res['data'] ?? null)) {
            return $res['data'];
        }
        return null;
    }

    /**
     * Save decoded Aadhaar photo to disk as JPEG.
     * Uses pre-converted `photo_jpeg_base64` first, falling back to Imagick on `photo_jp2_base64`.
     */
    public function savePatientPhoto(array $patientData, string $outputJpegPath): bool
    {
        $jpegDataUrl = $patientData['photo_jpeg_base64'] ?? '';
        if (is_string($jpegDataUrl) && preg_match('#^data:image/jpeg;base64,([A-Za-z0-9+/=\s]+)$#', $jpegDataUrl, $m)) {
            $bytes = base64_decode($m[1], true);
            if ($bytes !== false && strlen($bytes) > 0) {
                return file_put_contents($outputJpegPath, $bytes) !== false;
            }
        }

        // Fallback: convert raw JPEG2000 bytes server-side via Imagick if browser conversion was skipped
        $jp2Base64 = $patientData['photo_jp2_base64'] ?? '';
        if (is_string($jp2Base64) && $jp2Base64 !== '' && class_exists('Imagick')) {
            $jp2Bytes = base64_decode($jp2Base64, true);
            if ($jp2Bytes !== false) {
                $im = new Imagick();
                $im->readImageBlob($jp2Bytes);
                $im->setImageFormat('jpeg');
                $im->setImageCompressionQuality(90);
                $ok = $im->writeImage($outputJpegPath);
                $im->clear();
                $im->destroy();
                return $ok;
            }
        }

        return false;
    }

    private function sanitizeDeskId(string $raw): string
    {
        $clean = preg_replace('/[^a-zA-Z0-9_\-]/', '', trim($raw)) ?? '';
        if ($clean === '' || strlen($clean) > 64) {
            throw new InvalidArgumentException('Invalid desk_id (use 1-64 alphanumeric, dash, or underscore characters).');
        }
        return $clean;
    }

    private function requestJson(string $method, string $path): array
    {
        $url = $this->baseUrl . $path;
        $headers = ['Accept: application/json'];
        if ($this->apiKey !== '') {
            $headers[] = 'X-API-Key: ' . $this->apiKey;
        }

        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT        => $this->timeoutSeconds,
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_SSL_VERIFYPEER => true,
        ]);

        $body = curl_exec($ch);
        $httpCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $curlErr = curl_error($ch);
        curl_close($ch);

        if ($body === false) {
            throw new RuntimeException('Aadhaar API request failed: ' . $curlErr);
        }

        $decoded = json_decode($body, true);
        if (!is_array($decoded)) {
            throw new RuntimeException("Aadhaar API returned non-JSON response (HTTP {$httpCode}).");
        }
        if ($httpCode >= 400) {
            $msg = $decoded['error'] ?? $decoded['message'] ?? "HTTP {$httpCode}";
            throw new RuntimeException("Aadhaar API error ({$httpCode}): {$msg}");
        }

        return $decoded;
    }
}
```

### B. PHP Registration Page + Backend Polling Endpoint

#### 1. `poll_aadhaar.php` (Backend proxy endpoint so `API_KEY` stays server-side)
```php
<?php
declare(strict_types=1);
require_once __DIR__ . '/AadhaarIntakeClient.php';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

// Enforce your ERP's own receptionist session/auth check here before responding!
$deskId = trim((string) ($_GET['desk'] ?? ''));
if ($deskId === '') {
    http_response_code(400);
    echo json_encode(['status' => 'error', 'message' => 'Missing desk parameter']);
    exit;
}

try {
    $client = new AadhaarIntakeClient(
        getenv('AADHAAR_API_URL') ?: 'https://your-scanner-host',
        getenv('AADHAAR_API_KEY') ?: ''
    );
    $patient = $client->pollCheckin($deskId);
    echo json_encode($patient ? ['status' => 'ready', 'data' => $patient] : ['status' => 'waiting']);
} catch (Throwable $e) {
    http_response_code(502);
    echo json_encode(['status' => 'error', 'message' => 'Scanner service unavailable']);
}
```

#### 2. `register_patient.php` (Renders QR + instant SSE auto-fill + PHP polling fallback)
```php
<?php
declare(strict_types=1);
require_once __DIR__ . '/AadhaarIntakeClient.php';

$client = new AadhaarIntakeClient(
    getenv('AADHAAR_API_URL') ?: 'https://your-scanner-host',
    getenv('AADHAAR_API_KEY') ?: ''
);

// Auto-generate a unique random 10-digit numeric session_id per registration screen (prevents multi-device collisions)
$session = $client->createSession();
?>
<div class="aadhaar-qr-box">
  <p>Scan with phone camera to auto-fill patient details (Session <?= htmlspecialchars($session['session_id'], ENT_QUOTES, 'UTF-8') ?>)</p>
  <img src="<?= htmlspecialchars($session['qr_autosend_data_url'] ?? $session['qr_autosend_url'], ENT_QUOTES, 'UTF-8') ?>" width="200" height="200" alt="Pair Mobile Scanner" />
</div>

<form method="POST" action="save_patient.php" id="erp-patient-form">
  <img id="photo_preview" width="80" height="100" alt="Patient photo" />
  <input type="hidden" id="photo_jpeg_base64" name="photo_jpeg_base64" />
  <input type="text" id="full_name" name="full_name" placeholder="Full Name" required />
  <input type="date" id="dob" name="dob" required />
  <select id="gender" name="gender" required>
    <option value="">Gender</option>
    <option value="Male">Male</option>
    <option value="Female">Female</option>
    <option value="Other">Other</option>
  </select>
  <input type="text" id="aadhaar_masked" name="aadhaar_masked" placeholder="XXXX XXXX 1234" />
  <input type="text" id="mobile_hint" name="mobile" placeholder="Mobile Number" />
  <textarea id="address_full" name="address_full" rows="3" placeholder="Residential Address"></textarea>
  <input type="text" id="pincode" name="pincode" placeholder="PIN Code" />
  <button type="submit">Register Patient</button>
</form>

<script>
const DESK_ID = <?= json_encode($session['desk_id']) ?>;
const STREAM_URL = <?= json_encode($session['stream_url']) ?>;

function applyAadhaarDemographics(data) {
  if (!data) return;
  document.getElementById('full_name').value = data.name || '';
  document.getElementById('dob').value = data.dob || '';
  document.getElementById('gender').value = data.gender || '';
  document.getElementById('aadhaar_masked').value = data.aadhaarNumber || '';
  document.getElementById('address_full').value = data.address?.full || '';
  document.getElementById('pincode').value = data.address?.pincode || '';
  if (data.mobileLast4) {
    document.getElementById('mobile_hint').placeholder = 'Registered mobile ends in ' + data.mobileLast4;
  }
  const photo = data.photo_jpeg_base64 || '';
  if (/^data:image\/(jpeg|png);base64,/.test(photo)) {
    document.getElementById('photo_preview').src = photo;
    document.getElementById('photo_jpeg_base64').value = photo;
  }
}

// Primary: Real-time SSE push (requires ALLOWED_ORIGINS set on scanner server)
if (typeof EventSource !== 'undefined') {
  const es = new EventSource(STREAM_URL);
  es.addEventListener('checkin', (evt) => {
    try {
      const parsed = JSON.parse(evt.data);
      if (parsed?.data) applyAadhaarDemographics(parsed.data);
    } catch {}
  });
}

// Fallback: Server-side PHP poll every 2.5s (works even without cross-origin CORS)
setInterval(async () => {
  try {
    const res = await fetch('poll_aadhaar.php?desk=' + encodeURIComponent(DESK_ID));
    const json = await res.json();
    if (json.status === 'ready' && json.data) {
      applyAadhaarDemographics(json.data);
    }
  } catch {}
}, 2500);
</script>
```

---

## 4. Node.js ERP Implementation (Drop-In)

### A. Reusable Node.js Client (`aadhaarClient.js`)

```js
const SCANNER_BASE = (process.env.AADHAAR_API_URL || "https://your-scanner-host").replace(/\/+$/, "");
const API_KEY = (process.env.AADHAAR_API_KEY || "").trim();

function buildHeaders() {
  const headers = { Accept: "application/json" };
  if (API_KEY) headers["X-API-Key"] = API_KEY;
  return headers;
}

export async function createDeskSession(deskId = "") {
  const qs = deskId ? `?desk=${encodeURIComponent(deskId)}` : "";
  const res = await fetch(`${SCANNER_BASE}/api/session${qs}`, { headers: buildHeaders() });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body; // { desk_id, session_token, qr_autosend_url, stream_url, poll_url, ... }
}

export async function fetchDeskCheckin(deskId, { peek = false } = {}) {
  const qs = new URLSearchParams({ desk: deskId, peek: peek ? "1" : "0" });
  const res = await fetch(`${SCANNER_BASE}/api/patient-checkin?${qs}`, { headers: buildHeaders() });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || body.message || `HTTP ${res.status}`);
  return body.status === "ready" ? body.data : null;
}

export function extractJpegBuffer(patientData) {
  const dataUrl = patientData?.photo_jpeg_base64 || "";
  const match = dataUrl.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=\s]+)$/);
  return match ? Buffer.from(match[1], "base64") : null;
}
```

### B. Express ERP Routes (`routes/aadhaar.js`)

```js
import express from "express";
import { createDeskSession, fetchDeskCheckin } from "./aadhaarClient.js";

const router = express.Router();

// Protect these routes with your ERP's own authentication middleware
router.get("/session", async (req, res) => {
  try {
    const desk = String(req.query.desk || "").trim();
    const session = await createDeskSession(desk);
    return res.json(session);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

router.get("/poll", async (req, res) => {
  try {
    const desk = String(req.query.desk || "").trim();
    if (!desk) return res.status(400).json({ error: "Missing desk parameter" });
    const data = await fetchDeskCheckin(desk);
    return res.json(data ? { status: "ready", data } : { status: "waiting" });
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

export default router;
```

---

## 5. Field Mapping Reference (Aadhaar JSON → ERP Database)

| Aadhaar API JSON Field | Type / Format | Suggested ERP Column | Notes |
|---|---|---|---|
| `data.name` | `string` | `full_name` | Resident full name |
| `data.dob` | `YYYY-MM-DD` | `date_of_birth` | Already normalized from `DD-MM-YYYY` / `YYYY` |
| `data.gender` | `"Male" \| "Female" \| "Other"` | `gender` | Normalized from `M` / `F` / `T` |
| `data.aadhaarNumber` | `"XXXX XXXX 1234"` | `aadhaar_masked` | Masked per UIDAI compliance |
| `data.aadhaarLast4` | `"1234"` | `aadhaar_last4` | Last 4 digits only |
| `data.careof` | `string` | `guardian_name` | e.g. `S/O: ...`, `W/O: ...`, `D/O: ...` |
| `data.mobileLast4` | `"7890"` / `"XXXXXX7890"` / `null` | `mobile_last4` | UIDAI Secure QR omits full 10-digit mobile (V5 cards may include `XXXXXX` prefix) |
| `data.mobileRegistered` | `boolean` | `has_aadhaar_mobile` | `true` if mobile linked on Aadhaar |
| `data.emailRegistered` | `boolean` | `has_aadhaar_email` | Plaintext email is omitted by UIDAI |
| `data.address.full` | `string` | `address_line` | Complete formatted address |
| `data.address.house` / `street` / `vtc` / `district` / `state` / `pincode` | `string` | Granular address columns | Structured components for dropdown/PIN mapping |
| `data.photo_jpeg_base64` | `data:image/jpeg;base64,...` | `photo_path` / blob | Browser-converted 60×60 JPEG face thumbnail embedded by UIDAI in the QR |
| `data.photo_jp2_base64` | raw Base64 | Fallback only | Raw JPEG2000 bytes for server-side `Imagick` |
| `data.qr_format` | `"secure-qr" \| "legacy-xml"` | `kyc_source` | Audit trail of card format |

---

## 6. Quick cURL Verification Commands

```bash
# 1. Check service mode & auth status (public)
curl -s https://<SCANNER_HOST>/api/health

# 2. Create a random 10-digit session (add -H "X-API-Key: <KEY>" in production)
curl -s -H "X-API-Key: $API_KEY" \
  "https://<SCANNER_HOST>/api/session"

# 3. Poll for scanned patient details using the returned session_id
curl -s -H "X-API-Key: $API_KEY" \
  "https://<SCANNER_HOST>/api/patient-checkin?session_id=4829105736"
```
