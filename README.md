# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.9)

## Fixed in v9.9
1. **PDF & Word ID Card Download Fixed (`zlib` Added):** Fixed missing `require('zlib')` that caused PDF generation to fail, and upgraded the download trigger so both **PDF** and **Word (`.doc`)** A4 sheets download reliably on Android and Desktop.
2. **Full Uncropped Mobile ID Card Preview (Zero External CDN Needed):** Server-renders crisp SVG QR codes and Code 128B barcodes directly into the card HTML and centers the scaled card with exact pixel coordinates (`left = (containerWidth - 540*scale)/2`) so the entire card displays cleanly on any phone screen.
3. **Neon PostgreSQL Permanent Persistence Fix (`channel_binding` Strip + Cold-Start Retry):** Automatically strips `channel_binding=require` and `sslmode` from Neon `DATABASE_URL` (which can break `pg` v8.11.5 and cause silent fallback to temporary Render disk), retries sleeping Neon cold-starts cleanly, and shows live Neon PostgreSQL status on `/admin` and `/admin/backup`.
