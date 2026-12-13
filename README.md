# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.3)

## What's Fixed & Upgraded in v9.3
1. **ID Card Back & Front Precision Fix:**
   - Fixed Code128 barcode overflow on the back of the ID card (`viewBox` scaling + strict container clipping so it NEVER crosses over "TERMS & CONDITIONS").
   - Fixed left-alignment of Front info and Back Terms & Conditions bullet points.
   - Fixed full Ethiopian 3-part names on the Front so they display completely without `...` cutoff.
2. **Permanent Photo, File & Data Protection (Never Lose Data on Code Updates):**
   - Upgraded PostgreSQL pool to `15s` wake-up timeout with automatic reconnection (prevents Neon free-tier cold-start disconnects).
   - Upgraded `/admin/backup` with **Full Backup (ALL Data + ALL Photos & PDFs)** and **1-Click Full Restore** preserving exact IDs.
   - **Important Render Setup:** Set an active **Neon PostgreSQL** `DATABASE_URL` in Render → Environment Variables so every photo, PDF, and student record stays permanently in the cloud across unlimited code updates.
3. **Ultra-Fast Student Registration (`Submit Registration`):**
   - Automatic mobile photo compression (`max 420px`, ~25KB JPEG) before upload for instant submission even on mobile data.
   - Parallelized server registration (`Promise.all`) + fast non-blocking `bcrypt.hash(..., 8)` + instant button loading feedback and double-submit prevention.
