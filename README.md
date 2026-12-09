# Voltane（油电簿）

[English](README.md) | [中文](README.zh-CN.md)

> Self-hosted fuel & charging log for plug-in hybrids, EVs and petrol cars. Accurate per-segment fuel *and* electricity consumption for PHEVs, cost tracking, reminders and shared vehicles for the whole family.

## Highlights

- **Hybrid-aware consumption**: tank and battery are treated as inventories, so every segment reports L/100km and kWh/100km over the same distance, plus cost per km, equivalent fuel use and electric share.
- **Self-calibrating battery factor** learned from charging sessions (grid kWh per 1% SOC).
- **Idle / sentry drain** tracked separately via status snapshots; driving vs. overall consumption shown side by side.
- **Works with incomplete history**: start mid-life, add lump-sum summaries, detect missed refuels, graded results (A exact / B estimated / C rough / D insufficient).
- **Shared vehicles** with owner / editor / viewer roles, invite codes, activity feed, conflict and duplicate detection.
- **Fast entry**: auto-fill (two of quantity/price/amount, fill-to-full volume, time-of-use tariffs), favourite places, two-step charging, drafts, offline queue.
- Stats, calendar, monthly & yearly reports, reminders by date and/or mileage, CSV/JSON export, daily backups, PWA.

## Quick start

```bash
git clone https://github.com/fange173/voltane.git && cd voltane
# First install only. Keep your existing strong key when upgrading.
test -e .env || (umask 077; set -C; printf 'SECRET_KEY=%s\n' "$(openssl rand -hex 32)" > .env)
docker compose up -d
```

Open `http://<host>:8086` and sign in with `admin / admin123`, then change the password.

Stack: FastAPI + SQLite, zero-build ES-module frontend, Docker image `fange173/voltane` (amd64/arm64). License: MIT.

## Transfers and offline entries

Vehicle JSON v2 preserves entries, expenses, summaries, reminders, author names and marks whose two segment endpoints are included. Import remaps IDs, rejects the entire batch if the target ledger changes which marks take effect, and matches authors only to members of the destination vehicle by username. Unmatched names remain historical attributions, not accounts or permissions. Version 1 is still accepted. A single-vehicle export is not an instance backup: use SQLite snapshots for vehicle settings, membership, places and audit history.

After an online session loads vehicles and the PWA shell is installed (HTTPS or localhost), a cold offline launch can capture entries for the last local account. The service worker does not store API responses or tokens. The online home screen can reuse a local overview snapshot (including recent entries) only after the server confirms account and vehicle access. Signing out or confirming loss of access removes the corresponding snapshot. Offline entry mode does not display ledger history. Reconnection verifies the server session and vehicle permissions; rejected entries stay on the device. Use the local outbox on Records or Me to edit/retry, discard, or export a copy. Signing out clears the offline entry point; clearing site data removes local drafts. Outbox copies are separate from vehicle transfer JSON.
