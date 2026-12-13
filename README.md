# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.1)

## What's Fixed & Upgraded in v9.1
- **Removed `"Database Running in Local Safe Mode"` Banner:** Clean Admin dashboard with zero offline warning cards.
- **Zero Photo/File Loss on Edits:** All edit routes (`/admin/members/:id/edit`, `/admin/members/sheet-save`, `/admin/content/:type/:id/edit`, `/portal/profile`) use `COALESCE` to guarantee existing photos, images, and PDF attachments are strictly preserved whenever you edit records. Existing files are never deleted from the `files` table, and local fallback file buffers restore cleanly.
- **Fixed Afaan Oromoo Quote Escaping:** Serialized all 3-language dictionaries (`English`, `አማርኛ`, `Afaan Oromoo`) safely as JSON for guaranteed clean startup on Node 20.
- **All v9.0 Executive UI Features Included:** Top-left 3-language switcher, 4 background themes (`🎨`), categorized Bento Admin & Student hubs, inline editable Excel Members sheet, Pure Digital ID PNG/PDF download, Elections ON/OFF, Leadership directory, Payments & Telebirr config, and Suggestion Box.

## Permanent Cloud Storage (Important for Render Free Tier)
To ensure photos and records persist even after Render restarts or redeploys, update `DATABASE_URL` in Render → **Environment** with an active **Neon PostgreSQL** (free forever) or Render PostgreSQL connection string.
