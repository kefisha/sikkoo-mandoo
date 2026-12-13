# Siikkoo-Mandoo Students Association · MWU Digital Portal (v8.4)

## What's Fixed in v8.4
- **100% Fix for `getaddrinfo ENOTFOUND` Crash:** Added `HybridSessionStore` so `express-session` never crashes when Render's PostgreSQL host is unreachable or expired.
- **Full SQL Fallback + Local Persistence:** Complete CRUD support (`INSERT`, `SELECT`, `UPDATE`, `DELETE`) with automatic local JSON fallback (`sikkoo_local_data.json`) when PostgreSQL is offline.
- **Broadcast Field Bug Fixed:** Fixed `/admin/broadcast` target campus selector (`target_campus`) and added live broadcast banner display on Student Dashboard.
- **All Features Verified:** Elections (ON/OFF + multi-choice member candidates), Leadership (Full Name, Dept, Year, Phone, Block, Room, Photo), Suggestion Box, Payments & Dynamic CBE/Telebirr Account Settings, Pure Digital ID Card PNG/PDF Download, QR Attendance, Lost & Found, Alumni, Forum, Certificates.

## Deployment on Render
1. Upload `server.js`, `package.json`, `.env.example`, and `README.md` to GitHub (`main` branch).
2. Connect to Render (Node 20 Web Service) — Build: `npm install`, Start: `npm start`.
3. For permanent cloud database storage, set `DATABASE_URL` in Render Environment Variables to an active **Neon** or **Render PostgreSQL** connection string.
