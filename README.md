# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.8)

## Fixed in v9.8
1. **Zero Cropping on Mobile ID Card Preview:** Fixed CSS transform origin (`top left` centered via `translateX(-wPx/2) scale(sc)`) so the full 540px ID card—including left logo, QR code, and right border—renders completely inside mobile screens without cutting off.
2. **Reliable Android Download for PDF & Word (`.doc`):** Wired both Batch and Single ID exports to request an instant server download URL (`GET /download-export/...`) and open it directly so Android browsers and WebViews download both PDF and Word files reliably.
