# Siikkoo-Mandoo Students Association · MWU Digital Portal (v9.7)

## Fast Loading Optimizations in v9.7
- **Parallel Database Queries (`Promise.all`):** Student dashboard and portal queries execute in parallel instead of waiting one by one.
- **Zero Artificial Query Delays:** Removed multi-second retry loops on every query so pages respond immediately.
- **Fast Startup Middleware:** Never blocks page rendering waiting on background schema initialization.
- **Render Keep-Alive Tip:** In Render Dashboard, set a free UptimeRobot / Cron ping to `/healthz` every 5 minutes so the free web service stays warm and opens instantaneously even on mobile data.
