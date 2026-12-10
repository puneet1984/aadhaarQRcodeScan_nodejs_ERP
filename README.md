# Aadhaar Intake — QR Scanner & ERP Bridge

Ultra-HD, offline-first Aadhaar QR scanner built for clinical and reception desks to scan original, laminated, legacy XML, or Xerox photocopied Aadhaar cards via smartphone or desktop camera and stream structured demographic JSON + JPEG photos into any external **PHP** or **Node.js** ERP application.

---

## Architecture Flow

```
1. Node.js Express Service (HTTPS / Port 3001)
   ├── Serves redesigned Clinical Slate & Teal scanner app (index.html, css/, script/)
   ├── Serves local vendor assets (/vendor/zxing-wasm, /vendor/html5-qrcode, /vendor/pako)
   ├── Exposes CORS-enabled /api/* endpoints for external PHP / Node.js ERPs
   └── Generates desk sessions (/api/session) and pairing QR PNGs (/api/qr)

2. Ultra-HD Camera + Multi-Engine QR Detection (script/modules/camera.js & qr_engines.js)
   ├── Requests 4K UHD (3840x2160) -> 1440p QHD (2560x1440) -> 1080p -> 720p with continuous autofocus & torch toggle
   ├── Crops live video to the centered square guide box (up to 1600x1600 native sensor pixels)
   ├── Primary Engine:    Sec-ant/zxing-wasm (C++ zxing-cpp WASM, tryHarder + tryRotate + tryInvert + tryDenoise)
   ├── Fallback Engine 1: mebjas/html5-qrcode (live camera fallback + file scan fallback)
   └── Fallback Engine 2: jsQR (fast pixel-matrix fallback)

3. In-Browser Aadhaar Decoder (script/modules/aadhaar.js, bytes.js, jpeg_decoder.js)
   ├── Modern UIDAI Secure QR (V1–V4): BigInt decimal -> pako gunzip -> 0xFF delimited fields + SHA-256 contact hashes
   ├── Legacy XML QR Fallback (2015–2018): detects <?xml / <PrintLetterBarcodeData and parses via DOMParser
   ├── Photo Conversion: OpenJPEG converts embedded JP2/J2K bytes to browser-ready JPEG (data:image/jpeg;base64,...)
   └── Keeps patient PII strictly inside the browser until sent to the paired desk endpoint

4. Cross-App Desk Pairing & ERP Check-In API (server.js)
   ├── GET  /api/session               -> auto-generates a random 10-digit numeric session_id + pairing QR, SSE & poll URLs
   ├── GET  /api/qr?text=...           -> PNG pairing QR code for embedding inside PHP/Node.js forms
   ├── POST /api/patient-checkin       -> stages structured JSON + JPEG & raw JP2 Base64 for session_id (10 min TTL)
   ├── GET  /api/patient-checkin?session_id= -> HTTP polling endpoint (auto-consumes record once read)
   └── GET  /api/patient-checkin/stream -> Server-Sent Events (SSE) push stream for instant form auto-fill
```

---

## Key Features

- **Custom Clinical Slate & Deep Teal UI**:
  - Replaces all legacy saffron/government colors, backgrounds, and logos with a custom geometric SVG identity mark, crisp inline SVG iconography, and a 2-column desktop workspace (`Plus Jakarta Sans` + `DM Sans` + `JetBrains Mono`).
  - Displays all decoded demographic fields (photo, name, masked Aadhaar, DOB, gender, full address, mobile last 4, email status, issue date) together in one clean review view without card-flipping.
  - Automatically switches to a distraction-free single-column mobile scanner UI when opened via `?mode=mobile`.
- **Damaged & Xerox Photocopy Optimizations**:
  - Requests **4K (3840×2160) / 1440p (2560×1440)** video streams first (automatically stepping down on older lenses/webcams) with post-start capability upgrade and `focusMode: "continuous"`.
  - Includes a **Flash / Torch toggle**, **Zoom slider (1.0×–3.0×)**, automatic live **Xerox Enhancement Passes** (`image_enhance.js`), and one-tap **Deep Scan (Xerox)** using `ImageCapture.takePhoto()` up to **4096px** edge (~12–16MP).
- **One-Step Mobile Auto-Send (`?autosend=1`)**:
  - Pairing QR URLs support `&autosend=1` so the phone automatically transfers decoded demographics to the paired desk immediately after scanning.

---

## Calling This App from Another PHP or Node.js App

> For complete copy-paste **PHP (`AadhaarIntakeClient.php`, `poll_aadhaar.php`, `register_patient.php`)** and **Node.js (`aadhaarClient.js`, Express routes)** implementation code, error codes, and database field mappings, see **`ERP_INTEGRATION.md`**.

Because all `/api/*` routes include CORS headers (configurable via `ALLOWED_ORIGINS`), any external PHP or Node.js application can fetch patient demographics using a receptionist's phone in 3 steps:

### Step 1 — Request a Session from Your ERP
Call `GET https://<SCANNER_HOST>/api/session`. Every call automatically generates a unique random 10-digit numeric `session_id` (e.g. `4829105736`) so multiple receptionists or devices can scan concurrently without collisions (you may still pass `?session_id=` or `?desk=` if you want a custom ID).

```json
{
  "session_id": "4829105736",
  "desk_id": "4829105736",
  "mobile_url": "https://<SCANNER_HOST>/?desk=4829105736&mode=mobile",
  "mobile_autosend_url": "https://<SCANNER_HOST>/?desk=4829105736&mode=mobile&autosend=1",
  "qr_url": "https://<SCANNER_HOST>/api/qr?text=...",
  "qr_autosend_url": "https://<SCANNER_HOST>/api/qr?text=...",
  "qr_data_url": "data:image/png;base64,...",
  "qr_autosend_data_url": "data:image/png;base64,...",
  "poll_url": "https://<SCANNER_HOST>/api/patient-checkin?desk=4829105736",
  "stream_url": "https://<SCANNER_HOST>/api/patient-checkin/stream?desk=4829105736",
  "ttl_seconds": 600
}
```

### Step 2 — Show the Pairing QR on Your Registration Page
Embed `<img src="<?= $session['qr_autosend_url'] ?>" width="200" height="200">` on your PHP or Node.js registration screen. When the receptionist scans it with their phone, the phone opens the Ultra-HD camera paired to that unique `session_id`.

### Step 3 — Receive Decoded Demographics (SSE Push or HTTP Polling)

- **Instant Browser Auto-Fill (SSE — works in both PHP and Node.js frontends)**:
  ```js
  const es = new EventSource(session.stream_url);
  es.addEventListener("checkin", (evt) => {
    const { data } = JSON.parse(evt.data);
    // data.name, data.dob (YYYY-MM-DD), data.gender, data.aadhaarNumber,
    // data.mobileLast4, data.address.full, data.photo_jpeg_base64, data.photo_jp2_base64
  });
  ```
- **Server-Side Polling (PHP cURL / Node.js `fetch`)**:
  - Poll `GET /api/patient-checkin?session_id=4829105736` (or `?desk=4829105736`).
  - Returns `{ "status": "waiting" }` until scanned, then `{ "status": "ready", "data": { ... } }` and clears the staging entry immediately after read (add `&peek=1` to read without consuming).

---

## API-Only Mode & API Key Authentication

### 1. Disable Frontend UI (API-Only Toggle)
You can switch the server into pure API-only mode either by changing `DEFAULT_DISABLE_FRONTEND_UI = true` at the top of `server.js` or by setting an environment variable:

- `DISABLE_FRONTEND_UI=true`:
  - `GET /` returns a JSON service descriptor (`mode: "api-only"`) instead of HTML.
  - `/demo`, `/mobile`, `/index.html`, `/css/*`, `/script/*`, `/images/*`, and `/vendor/*` return `404` JSON.
  - All `/api/*` routes remain active.
- `ALLOW_MOBILE_SCANNER_ONLY=true` *(optional, defaults to `false`)*:
  - When combined with `DISABLE_FRONTEND_UI=true`, keeps desktop UI and `/demo` disabled while still allowing phones to open signed mobile-only scanner URLs (`/?desk=<ID>&mode=mobile&token=<SESSION_TOKEN>`).

### 2. Optional (Testing) / Mandatory (Production) API Key
- **Testing / Development (`NODE_ENV=development` or unset)**:
  - Leaving `API_KEY` empty makes authentication optional so you can test locally with zero friction.
  - Setting `API_KEY=<your-secret>` enables API key verification immediately (or override with `REQUIRE_API_KEY=false` in dev).
- **Production (`NODE_ENV=production`)**:
  - `API_KEY` is **strictly mandatory** and cannot be disabled. If `API_KEY` is missing in production, all protected `/api/*` endpoints fail closed with `503 Service Unavailable`.
  - Pass the key via header on server-to-server calls:
    - `X-API-Key: <API_KEY>` **or**
    - `Authorization: Bearer <API_KEY>`
  - When API key auth is active, `/api/session` returns a 10-minute **desk-scoped HMAC `session_token`** embedded in `qr_autosend_url`, `mobile_autosend_url`, and `stream_url`, so phones and browser SSE listeners can authenticate to their assigned desk without ever exposing your master `API_KEY` to client devices.
  - Wildcard CORS (`*`) is automatically disabled whenever API key enforcement is active; configure explicit allowed ERP domains via `ALLOWED_ORIGINS`.

---

## Routes & API Endpoints

| Route | Method | Auth | Description |
|---|---|---|---|
| `/api/health` | `GET` | Public | Returns `{ status, mode, ui_enabled, api_key_required, api_key_configured, environment }`. |
| `/api/session` | `GET` | `API_KEY` | Generates a random 10-digit numeric `session_id` (or accepts optional `?session_id=`) and returns signed QR, mobile, SSE, and poll URLs. |
| `/api/qr?text=...` | `GET` | `API_KEY` or session `token` | Generates a crisp 260×260 PNG QR code for mobile pairing. |
| `/api/patient-checkin` | `POST` | `API_KEY` or session `token` | Receives decoded Aadhaar JSON and stages it for `session_id` / `desk_id` (10-minute TTL). |
| `/api/patient-checkin?desk=<ID>` | `GET` | `API_KEY` or session `token` | Polls and consumes the staged Aadhaar JSON (`?peek=1` to read without consuming). |
| `/api/patient-checkin/stream?desk=<ID>` | `GET` | `API_KEY` or session `token` | Server-Sent Events (SSE) stream pushing `checkin` events immediately on scan. |
| `/` | `GET` | UI *(JSON if UI disabled)* | Scanner UI & random-session mobile pairing workspace (or JSON status when `DISABLE_FRONTEND_UI=true`). |
| `/mobile` | `GET` | UI | Shortcut redirect to `/?desk=<RANDOM_ID>&mode=mobile`. |
| `/demo` | `GET` / `POST` | UI | Sample ERP Patient Registration desk with auto-generated random numeric session ID. |

> **Note on Email & Mobile Privacy (UIDAI Specification)**: UIDAI Secure QR codes intentionally omit plaintext email addresses and full 10-digit mobile numbers. Instead, they include `emailRegistered` / `mobileRegistered` flags, the last 4 digits of the mobile number (V2+), and 32-byte SHA-256 hashes (`emailHash` and `mobileHash`) positioned right before the 256-byte RSA signature so an ERP can optionally verify user-entered contact details offline.

---

## Project Structure

```
.
├── index.html                  # Redesigned scanner UI, random-session mobile pairing & verified record view
├── server.js                   # Express server, CORS, /api/session, /api/qr, /api/patient-checkin, /demo
├── package.json                # Node.js scripts & dependencies (express, zxing-wasm, html5-qrcode, pako, qrcode)
├── metadata.json               # App metadata & camera iframe permission
├── css/
│   ├── base.css                # Clinical Slate & Deep Teal tokens, typography, top bar & responsive shell
│   └── components.css          # 2-column workspace, viewfinder brackets & single-view identity record
├── script/
│   ├── main.js                 # UI controller, random session pairing, auto-send & SSE/polling sync
│   ├── modules/
│   │   ├── image_enhance.js    # Xerox contrast/sharpen, anti-toner-bleed, adaptive threshold & smart crops
│   │   ├── qr_engines.js       # 3-tier QR engine (zxing-wasm -> html5-qrcode -> jsQR) + Xerox deep scan
│   │   ├── camera.js           # 4K/1440p camera, autofocus, torch, zoom, 1600px crop & 4096px ImageCapture Deep Scan
│   │   ├── aadhaar.js          # UIDAI Secure QR (V1–V4) & Legacy XML QR (DOMParser) decoder + hash verification
│   │   └── jpeg_decoder.js     # OpenJPEG WASM decoder (JP2/J2K -> browser JPEG data URL)
│   └── utils/
│       ├── bytes.js            # BigInt decimalToBytes, pako gunzip (with fallback), bytesToBase64
│       ├── dom.js              # Status indicator helper
│       └── format.js           # Aadhaar masking, ISO DOB normalization & ERP JSON formatter
├── images/
│   └── default_user.svg        # Clinical slate portrait placeholder
├── .env.example                # Environment variable reference (UI toggle, API_KEY, NODE_ENV, ALLOWED_ORIGINS)
├── .gitignore                  # Git ignore rules (node_modules, .env, logs, IDE/OS files)
├── .dockerignore               # Container build ignore rules
├── ERP_INTEGRATION.md          # Drop-in PHP & Node.js ERP API implementation reference & field mappings
└── README.md                   # Living documentation of app architecture and APIs
```

---

## Environment Variables & Running Locally

`server.js` automatically loads a `.env` file in the project root on startup (without overwriting already-exported shell/PM2 variables). See `.env.example` for all supported variables:
- `PORT` (default `3001`, or set via environment): HTTP server port.
- `NODE_ENV` (`development` | `production`): Setting `production` makes `API_KEY` mandatory (fail-closed `503` if unset).
- `DISABLE_FRONTEND_UI` (`false` | `true`): Disables the web frontend (including `/ui-session` and `/demo`) and runs strictly in API-only mode.
- `ALLOW_MOBILE_SCANNER_ONLY` (`false` | `true`): Optional companion to `DISABLE_FRONTEND_UI=true` that allows only signed mobile scanner URLs (`?mode=mobile&token=...`).
- `API_KEY`: Secret key required on `/api/*` via `X-API-Key` or `Authorization: Bearer <API_KEY>` (optional in dev when unset, mandatory in production).
- `REQUIRE_API_KEY` (`true` | `false`): Optional override in non-production environments (ignored in production).
- `ALLOWED_ORIGINS`: Comma-separated list of explicit allowed browser origins for `/api/*` CORS (required for browser SSE/fetch when `API_KEY` is enforced).
- `PUBLIC_BASE_URL` *(optional)*: Explicit public origin (e.g. `https://scanner.example.com`) for generated mobile QR and API URLs. When omitted, public domains automatically default to `https://` even if a reverse proxy omits `X-Forwarded-Proto`.

```bash
npm install
npm run dev
```

Open `http://localhost:3000` (or your HTTPS URL for mobile camera access). Use `npm run lint` to syntax-check all server and client modules.
