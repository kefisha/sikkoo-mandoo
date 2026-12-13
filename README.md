# Siikkoo-Mandoo Students Association · MWU Digital Portal (v10.0)

## Root-Cause Fix in v10.0
- **Fixed Fatal Client-Side JS SyntaxError on Digital ID Studio (`/admin/id-cards`):**
  - Inside the server template literal, `Cardholder\'s signature` was emitted to the browser as an unescaped single quote (`'Cardholder's signature'`), which caused a browser `SyntaxError` that prevented the entire `<script>` block on `/admin/id-cards` from running.
  - Because that script could not parse, BOTH the responsive card preview (`fitAdminIdPreview` / `renderA4Preview`) AND the Download buttons (`submitSingleExport` / `submitBatchExport`) were completely disabled.
  - Fixed by replacing it with `Cardholder&#39;s signature`, plus adding native HTML form-submit fallback on both PDF and Word buttons and restoring certificate PDF/PNG libraries.
