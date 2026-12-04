# Changelog

## 1.0.0

- First open-source release for the Breezell Plugin Market.
- Supports both free **Quick Tunnels** (`trycloudflare.com`, zero account setup) and **Fixed-Domain Named Tunnels** with one-click Cloudflare API provisioning (tunnel creation/reuse, ingress routing, proxied CNAME without overwriting existing records, and one-click teardown).
- Dedicated visual control page accessible from **Box › Plugins**, the activity bar, status bar, or Command Palette, with live connection topology, status cards, setup wizard, settings toggles, and color-coded terminal logs.
- Bilingual UI and localized metadata/README (`en`, `zh-CN`, `zh-TW`) following Breezell's display language.
- Verifies downloaded official `cloudflared` releases against GitHub Releases SHA-256 digests before execution.
- Single-instance lock across windows, automatic reconnect with backoff, QUIC-to-HTTP/2 fallback, background public `/healthz` verification, and optional `cf_tunnel` AI tool (`agent.tools`).
