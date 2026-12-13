# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.6)

## What's Fixed & Upgraded in v9.6
1. **Instant Server-Side Digital ID Download (< 1–2 Seconds on Android APK & Desktop):**
   - Replaced slow client-side `html2canvas` rendering with a direct server-side PDF 1.4 & Word (`.doc`) CR80 ID generator (`POST /admin/id-cards/export`).
   - Select any number of **Leaders** (distinct VIP styles) and **Members** (uniform official style) and download a print-ready **A4 Portrait (`210mm × 297mm`)** sheet (**4 Front+Back CR80 IDs `85.6mm × 54mm` per page**) in **under 2 seconds** — zero browser lag and zero `blob:` URI errors.
2. **Neon PostgreSQL Cold-Start Wake-Up & Permanent Persistence Protection:**
   - Automatically strips accidental `psql '...'` wrappers or quotes from `DATABASE_URL` and retries Neon cold-start wake-up before every query so student lists, photos, and files are never diverted to temporary Render disk during deployment restarts.
