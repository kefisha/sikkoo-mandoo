# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.5)

## What's Fixed & Upgraded in v9.5
1. **Fixed Android APK / WebView Download Error (`Can only download HTTP/HTTPS URIs: blob:...`):**
   - Added real server-backed HTTPS file export endpoints (`POST /api/export-file` & `GET /download-export/:token/:filename`).
   - Every PDF, Word (`.doc`), and PNG download across ID Cards and Certificates now downloads via a real `https://...` URL so Android WebView (`DownloadManager`) and desktop browsers save files cleanly with zero `blob:` errors.
2. **Multi-Select A4 Print Sheet (PDF & Word `.doc` — 4 CR80 ID Cards per A4 Page):**
   - Inside `/admin/id-cards`, select any combination of **Leaders** (distinct VIP role colors & styles) and **Members** (uniform official member style) using search & checkboxes.
   - Automatically lays out **4 people per A4 Portrait page (`210mm × 297mm`)** at true CR80 physical ID card dimensions (**`85.6mm × 54mm`**) with **FRONT on the left** and **BACK on the right** — matching Image B (`MWU-Union-Mixed`).
   - Export with 1 tap as either **A4 PDF** (`Download A4 ID Sheet (PDF · 4 IDs/Page)`) or **A4 Microsoft Word** (`Download A4 ID Sheet (Word .doc · 4 IDs/Page)`).
