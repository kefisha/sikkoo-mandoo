# Siikkoo-Mandoo Students Association · MWU Digital Portal (v8.5)

## What's Fixed in v8.5
- **Fixed `rpath is not defined` on Admin Portal:** Repaired the path check inside `A()` so `/admin` and all Admin subpages open cleanly without error.
- **Improved Login & Session Handling:** Added deep-cloning in `HybridSessionStore`, disabled background `PgStore` prune crashes when PostgreSQL is offline, allowed Admin credentials to work smoothly even if role card wasn't tapped, and added clear notice when older student accounts need an active cloud `DATABASE_URL`.
- **Null-Safe Counts & Route Guards:** Hardened session guards and dashboard count queries across both Student and Admin portals.

## Deployment on Render
1. Upload `server.js`, `package.json`, `.env.example`, and `README.md` to GitHub (`main` branch).
2. Connect to Render (Node 20 Web Service) — Build: `npm install`, Start: `npm start`.
3. To restore permanent cloud storage for all student accounts, update `DATABASE_URL` in Render Environment Variables to an active **Neon** or **Render PostgreSQL** connection string.
