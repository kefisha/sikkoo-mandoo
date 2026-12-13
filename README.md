# Siikkoo-Mandoo Students Association · MWU Digital Portal (v8.6)

## What's New in v8.6
- **Live Editable Excel Spreadsheet on `/admin/members`:** All registered students appear in an ordered Excel-style spreadsheet (`#1, #2, #3...`) with sticky row numbers, green Excel header bar, inline editable cells for all 14 student fields (Full Name, Sex, Student ID, Campus, College, Department, Year, Block, Room, Zone/Woreda, Phone, Telegram, Email, Status), single-row Save, and bulk **"Save All Changes"**.
- **Ordered Sorting & Live Search:** Sort by Registration Order (`#1, #2, #3...`), Name A-Z, Newest First, Campus, Department, or Year, plus instant typing filter.
- **Quick Add Student Row & `.xls` + `.csv` Export:** Add students directly inside the sheet and download the exact ordered table as a formatted Excel `.xls` file or `.csv`.

## Deployment on Render
1. Upload `server.js`, `package.json`, `.env.example`, and `README.md` to GitHub (`main` branch).
2. Connect to Render (Node 20 Web Service) — Build: `npm install`, Start: `npm start`.
3. Set `DATABASE_URL` in Render Environment Variables to an active **Neon** or **Render PostgreSQL** connection string for permanent cloud storage.
