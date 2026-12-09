# Security

- Configure a persistent random `SECRET_KEY` (32+ characters) **before** startup. Missing, short and sample values are rejected. Reusing your existing strong key preserves sessions; rotating it signs users out. Change the initial `admin` password.
- Expose the app outside your LAN only through HTTPS (reverse proxy / VPN); then set `COOKIE_SECURE=true`, and `TRUST_PROXY_HEADERS=true` only behind a trusted proxy.
- Never commit `data/*.db*` or `data/backups/`.
- Report vulnerabilities privately via GitHub Security Advisories on `fange173/voltane`.
