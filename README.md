# Aadhaar Intake — QR Scanner & ERP Bridge

An offline-first Aadhaar QR scanner and API bridge built for hospital and reception desks. Scan original, laminated, legacy XML, or photocopied Aadhaar cards from a phone or desktop camera and transfer structured patient demographics and portrait photos into any **PHP** or **Node.js** ERP.

---

## Key Features

- **High-Resolution Camera & Photocopy Scanning**: Supports up to 4K / 1440p camera capture with autofocus, flashlight toggle, zoom slider, and a **Deep Scan (Xerox)** mode for faint or photocopied Aadhaar cards.
- **Broad Aadhaar Compatibility**: Decodes modern UIDAI Secure QR codes (V1–V5) as well as legacy XML Aadhaar QR codes directly in the browser—patient data stays local until sent to your paired ERP session.
- **Concurrent Multi-Device Sessions**: Every session automatically receives a unique random 10-digit numeric `session_id` (with a **New ID** button in the UI) so multiple desks or devices can scan simultaneously without collisions.
- **One-Step Mobile Pairing & Auto-Send**: Pair any smartphone by scanning the on-screen QR code; scanned records auto-send immediately to the waiting desktop or ERP registration form.
- **API-Only Mode & Environment-Based Auth**: Run with the full web UI or switch to pure API-only mode (`DISABLE_FRONTEND_UI=true`). `API_KEY` is optional during local development and strictly required in production (`NODE_ENV=production`).
- **Reverse-Proxy Friendly**: Automatically generates `https://` mobile pairing URLs on public domains (even when a reverse proxy omits forwarded protocol headers) and includes inline base64 QR images so pairing works cleanly behind Nginx, Apache, or WAFs.

---

## How ERP Integration Works

For complete copy-paste **PHP** and **Node.js** client code, database field mappings, and sample endpoints, see **[`ERP_INTEGRATION.md`](./ERP_INTEGRATION.md)**.

1. **Create a Session**: Your ERP backend calls `GET /api/session` and receives a unique random 10-digit `session_id`, a ready-to-render pairing QR (`qr_autosend_data_url` or `qr_autosend_url`), a live push URL (`stream_url`), and a polling URL (`poll_url`).
2. **Display the Pairing QR**: Show the QR code on your registration screen. Scanning it with a receptionist's phone opens the mobile scanner paired to that session.
3. **Receive Patient Data**: Auto-fill your registration form instantly via Server-Sent Events (`stream_url`) or poll `GET /api/patient-checkin?session_id=<ID>` from your backend.

---

## Endpoints Overview

| Route | Method | Auth | Purpose |
|---|---|---|---|
| `/api/health` | `GET` | Public | Returns service mode (`full` / `api-only`), environment, and API key status. |
| `/api/session` | `GET` | `API_KEY` | Creates a random 10-digit `session_id` and returns signed mobile, QR (`qr_url` & `qr_data_url`), SSE, and poll URLs. |
| `/api/qr?text=...` | `GET` | `API_KEY` or session token | Generates a PNG QR code image for mobile pairing. |
| `/api/patient-checkin` | `POST` | `API_KEY` or session token | Stages decoded Aadhaar demographics for a session (expires after 10 minutes). |
| `/api/patient-checkin?session_id=<ID>` | `GET` | `API_KEY` or session token | Polls and consumes the staged record (`&peek=1` to read without removing). |
| `/api/patient-checkin/stream?session_id=<ID>` | `GET` | `API_KEY` or session token | Live Server-Sent Events (SSE) stream for instant form auto-fill. |
| `/` | `GET` | Web UI *(JSON if UI disabled)* | Scanner workspace & phone pairing UI (returns JSON status when `DISABLE_FRONTEND_UI=true`). |
| `/mobile` | `GET` | Web UI | Opens the mobile-only camera view with a fresh random session ID. |
| `/demo` | `GET` / `POST` | Web UI | Sample ERP patient registration page to test live phone-to-desk auto-fill. |

> **UIDAI QR Data Notes**:
> - **Photo size**: UIDAI embeds a tightly cropped **60×60** face thumbnail inside Secure QR codes to keep the QR scannable; the larger portrait printed on the physical card is not stored in the QR.
> - **Email & Mobile**: UIDAI Secure QR codes omit plaintext email addresses and full 10-digit mobile numbers, providing registration flags, the last 4 mobile digits (V2+), and SHA-256 verification hashes where present.

---

## Configuration (`.env`)

Copy `.env.example` to `.env` and adjust as needed. The server loads `.env` automatically on startup without overriding variables already exported by your shell, PM2, or systemd.

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3001` | Server port. |
| `NODE_ENV` | `development` | Set to `production` to make `API_KEY` mandatory on protected routes. |
| `DISABLE_FRONTEND_UI` | `false` | Set to `true` to disable the web UI and run strictly as an API service. |
| `ALLOW_MOBILE_SCANNER_ONLY` | `false` | When `DISABLE_FRONTEND_UI=true`, set to `true` to keep signed mobile scanner links accessible to phones. |
| `API_KEY` | *(empty)* | Secret key sent via `X-API-Key` or `Authorization: Bearer`. Optional in development, mandatory in production (returns `503` if missing in production). |
| `REQUIRE_API_KEY` | *(auto)* | Optional override in development (`true` / `false`). Ignored in production. |
| `ALLOWED_ORIGINS` | *(empty)* | Comma-separated ERP domains allowed for cross-origin browser requests when `API_KEY` is enforced. |
| `PUBLIC_BASE_URL` | *(auto)* | Optional explicit public URL (e.g., `https://scanner.example.com`) for generated QR links. Public domains default to `https://` automatically. |

---

## Running Locally & Deployment

```bash
npm install
npm run dev
```

- For production deployments (e.g. behind Nginx/Apache + PM2), set `NODE_ENV=production`, configure a strong `API_KEY` in `.env`, and serve over **HTTPS** (required by mobile browsers for camera access).
- Note for PM2 users: if PM2 was originally started with `NODE_ENV=production`, its saved process environment takes precedence over `.env`; either configure `API_KEY` in `.env` or recreate the PM2 process with your desired environment.
- Run `npm run lint` to verify syntax across server and client scripts.
