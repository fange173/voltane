"""Regression coverage for the fast web paths. Existing mobile/full responses are the oracle."""
from contextlib import contextmanager
from datetime import date, datetime, timedelta
import json
import re

import pytest
from sqlalchemy import event, select

from app.database import (DismissedHint, Expense, Record, Reminder, ReminderMute, SessionLocal,
                          User, Vehicle, VehicleMember, engine)
from app.engine.aggregate import _odo_at
from app.services import bump


@contextmanager
def select_count():
    seen = []

    def count(_conn, _cursor, sql, *_):
        if sql.lstrip().upper().startswith("SELECT"):
            seen.append(sql)

    event.listen(engine, "before_cursor_execute", count)
    try:
        yield seen
    finally:
        event.remove(engine, "before_cursor_execute", count)


def get_data(client, path, **params):
    r = client.get(path, params=params)
    r.raise_for_status()
    return r.json()


def test_static_release_graph_and_legacy_endpoints(_app):
    html = _app.get("/new/charge").text
    base = re.search(r'src="(/static/v/[a-f0-9]{24}/)js/main.js"', html)[1]
    assert "__ASSET_" not in html and _app.get("/static/index.html").text == html
    worker = _app.get("/sw.js")
    files = set(json.loads(re.search(r"const ASSETS = (.*);", worker.text)[1]))
    assert base + "shell.html" in files and _app.get(base + "shell.html").text == html
    assert worker.headers["cache-control"] == "no-cache" and not any("/api/" in url for url in files)
    seen, todo = set(), ["main"]
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        path = base + f"js/{name}.js"
        r = _app.get(path)
        assert path in files and r.status_code == 200 and "immutable" in r.headers["cache-control"]
        todo.extend(re.findall(r'from "\./([\w-]+)\.js"', r.text))
    # Home no longer plots sparklines. Its basis drawer and sheet navigation stay light.
    assert {"list-rows", "ui", "sheet-history", "form-feedback"} <= seen
    assert "sparkline" not in seen and base + "js/sparkline.js" in files
    assert not seen.intersection({"records", "reminders", "stats", "charts", "record-form"})
    for name in ("record-form", "local-entries", "stats", "auth"):
        assert base + "js/" + name + ".js" in files
    assert _app.get(base.replace(base.split("/")[3], "stale") + "js/main.js").status_code == 404
    assert _app.get("/static/js/main.js").headers["cache-control"] == "no-cache"
    legacy_css = "/static/style.css?v=previous"
    css = _app.get(legacy_css)
    assert css.content == _app.get(base + "style.css").content
    assert _app.get(legacy_css, headers={"If-None-Match": css.headers["etag"]}).status_code == 304


def test_bootstrap_scoped_constant_query_and_empty_reminder_work(vehicle, make_user, _app):
    stranger = make_user()
    with SessionLocal() as db:
        for i in range(10):
            v = Vehicle(name=f"fixture {i}", created_by=vehicle.uid)
            db.add(v)
            db.flush()
            db.add(VehicleMember(vehicle_id=v.id, user_id=vehicle.uid, role="editor"))
        db.commit()
    with select_count() as queries:
        r = vehicle.get("/api/bootstrap")
    assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    assert len(queries) == 2  # account + one visibility-scoped grouped query
    data = r.json()
    assert data["user"] == get_data(vehicle, "/api/auth/me")
    assert data["vehicles"] == get_data(vehicle, "/api/vehicles", web=True)
    assert [{k: v for k, v in row.items() if k != "cache_scope"} for row in data["vehicles"]] == get_data(vehicle, "/api/vehicles")
    assert len(data["vehicles"]) == 11 and get_data(stranger, "/api/bootstrap")["vehicles"] == []
    assert _app.get("/api/bootstrap").status_code == 401
    assert vehicle.get("/api/bootstrap", headers={"X-Voltane-Account": str(stranger.uid)}).status_code == 409
    with select_count() as due_queries:
        assert get_data(vehicle, "/api/reminders/due") == {"count": 0, "items": []}
    assert len(due_queries) == 2
    assert not any("FROM records" in sql or "FROM expenses" in sql for sql in due_queries)


def test_report_validator_checks_access_day_query_and_committed_dependencies(vehicle, make_user, monkeypatch):
    from app.routers import stats
    member = make_user("viewer")
    vid = vehicle.vid
    url = f"/api/stats/overview?vehicle_id={vid}"
    vehicle.post(f"/api/vehicles/{vid}/members",
                 json={"username": member.username, "role": "viewer"}).raise_for_status()
    today = date(2026, 9, 1)
    monkeypatch.setattr(stats, "_today", lambda: today)
    first = vehicle.get(url)
    tag = first.headers["etag"]
    assert "private" in first.headers["cache-control"]
    with monkeypatch.context() as m:
        def forbidden(*_):
            pytest.fail("304 must not load a ledger")
        m.setattr(stats, "load_ledger", forbidden)
        with select_count() as sql:
            r = vehicle.get(url, headers={"If-None-Match": tag})
        assert (r.status_code, r.content, r.headers["etag"]) == (304, b"", tag)
        assert len(sql) <= 4
    assert vehicle.get(url + "&range=all", headers={"If-None-Match": tag}).status_code == 200
    viewer = member.get(url, headers={"If-None-Match": tag})
    viewer.raise_for_status()
    assert viewer.status_code == 200 and viewer.headers["etag"] != tag
    today += timedelta(days=1)
    assert vehicle.get(url, headers={"If-None-Match": tag}).status_code == 200

    def changed(mutate):
        before = vehicle.get(url).headers["etag"]
        with SessionLocal.begin() as db:
            mutate(db)
        r = vehicle.get(url, headers={"If-None-Match": before})
        assert r.status_code == 200 and r.headers["etag"] != before

    changed(lambda db: db.add(Expense(vehicle_id=vid, occurred_at=datetime(2026, 9, 1), category="other",
                                      amount_cents=100, created_by=vehicle.uid)))
    changed(lambda db: db.add(DismissedHint(vehicle_id=vid, user_id=vehicle.uid, hint_key="fixture")))
    changed(lambda db: db.add(Reminder(owner_user_id=vehicle.uid, title="personal", due_date=today)))
    with SessionLocal() as db:
        rid = db.scalar(select(Reminder.id).where(Reminder.owner_user_id == vehicle.uid))
    changed(lambda db: db.add(ReminderMute(reminder_id=rid, user_id=vehicle.uid)))
    changed(lambda db: setattr(db.get(User, vehicle.uid), "display_name", "updated"))
    changed(lambda db: setattr(db.get(Vehicle, vid), "name", "new vehicle name"))
    # A rolled-back write must not invalidate a previously validated representation.
    tag = vehicle.get(url).headers["etag"]
    with SessionLocal() as db:
        db.get(Vehicle, vid).name = "rollback"
        db.flush()
        db.rollback()
    assert vehicle.get(url, headers={"If-None-Match": tag}).status_code == 304

    viewer_tag = member.get(url).headers["etag"]
    vehicle.delete(f"/api/vehicles/{vid}/members/{member.uid}").raise_for_status()
    assert member.get(url, headers={"If-None-Match": viewer_tag}).status_code == 404
    assert get_data(member, "/api/bootstrap")["vehicles"] == []


def test_new_neighbor_window_matches_full_legacy_timeline(vehicle, make_user):
    vid = vehicle.vid
    t = datetime(2026, 5, 2, 10)
    with SessionLocal.begin() as db:
        v = db.get(Vehicle, vid)
        v.initial_odometer_km = 750
        v.delivery_date = date(2026, 4, 30)
        rows = []
        for i, seconds in enumerate((0, 10, 10, 35, 65, 190, 500)):
            r = Record(vehicle_id=vid, kind="charge", occurred_at=t + timedelta(seconds=seconds),
                       odometer_km=800 + i * 10, odometer_estimated=i == 4, soc_before_pct=25,
                       soc_after_pct=65 + i, charge_kwh=8, charge_type="home", amount_cents=400, created_by=vehicle.uid)
            db.add(r)
            rows.append(r)
        e = Expense(vehicle_id=vid, category="parking", occurred_at=t + timedelta(seconds=10),
                    odometer_km=825, amount_cents=300)
        db.add(e)
        bump(v)
        db.flush()
        eid, rid = e.id, rows[2].id
    for kind, editing in (("charge", None), ("charge", rid), ("expense", eid)):
        params = {"vehicle_id": vid, "kind": kind}
        legacy = get_data(vehicle, "/api/records/prefill", **params, timeline=True)
        timeline = legacy["timeline"]
        own = next((i for i, p in enumerate(timeline) if p["id"] == editing
                    and bool(p.get("expense")) == (kind == "expense")), None)
        for at in ("2026-05-01T08:00", "2026-05-02T10:00", "2026-05-02T10:01", "2026-05-02T10:09"):
            before, after = [], []
            for i, p in enumerate(timeline):
                if i == own:
                    continue
                same_minute_before = own is None or timeline[own]["time"] != at or i < own
                (before if p["time"] < at or (p["time"] == at and same_minute_before) else after).append(p)
            prev = next(([p["time"], p["odo"]] for p in reversed(before) if p["odo"] is not None), ["2026-04-30", 750])
            nxt = next(([p["time"], p["odo"]] for p in after if p["odo"] is not None), None)
            soc = next((p.get("soc") for p in reversed(before) if p.get("soc") is not None), None)
            same = next((dict(p["same"], occurred_at=p["time"]) for p in reversed(before) if p.get("same")), None)
            args = {**params, "at": at, "options": False}
            if editing:
                args["editing_id"] = editing
            hint = get_data(vehicle, "/api/records/form-context", **args)
            assert hint == {"at": at, "prev": prev, "next": nxt, "soc": soc, "same": same}
    assert make_user().get("/api/records/form-context", params={**params, "at":at}).status_code == 404


def test_bisect_interpolation_preserves_duplicate_edge_and_logarithmic_access():
    t = datetime(2026, 1, 1)
    obs = [(t, 10), (t + timedelta(hours=1), 20), (t + timedelta(hours=1), 40), (t + timedelta(hours=2), 60)]
    assert [_odo_at(obs, t+timedelta(minutes=m), 5) for m in (-1, 0, 30, 60, 90, 121)] == [5, 5, 15, 20, 50, 60]

    class Index(list):
        reads = 0
        def __getitem__(self, key):
            assert not isinstance(key, slice)
            self.reads += 1
            return super().__getitem__(key)

    rows = Index((t + timedelta(minutes=i), i) for i in range(4096))
    assert _odo_at(rows, t + timedelta(minutes=4094, seconds=30), None) == 4094.5
    assert rows.reads < 20


def test_list_projection_months_cursor_and_energy_series_match_full_api(vehicle):
    vid = vehicle.vid
    t = datetime(2026, 1, 5, 8)
    with SessionLocal.begin() as db:
        for i in range(128):
            r = Record(vehicle_id=vid, created_by=vehicle.uid, occurred_at=t + timedelta(days=i),
                       odometer_km=1000 + i * 75, kind="fuel" if i % 4 == 0 else "charge", note="detail only")
            if r.kind == "fuel":
                r.fuel_is_full, r.fuel_liters, r.amount_cents, r.soc_before_pct = True, 18, 13000, 45
            else:
                r.charge_kwh, r.charge_type, r.amount_cents, r.soc_before_pct, r.soc_after_pct = 12, "home", 700, 20, 80
            db.add(r)
        db.add(Expense(vehicle_id=vid, created_by=vehicle.uid, occurred_at=t+timedelta(days=100), category="other",
                       amount_cents=0, odometer_km=8500, title="test", sub_items='[{"name":"test","cents":0}]'))
        bump(db.get(Vehicle, vid))
    mileage = get_data(vehicle, "/api/stats/mileage", vehicle_id=vid)
    km = {x["month"]: x["km"] for x in mileage["months"]}
    opts, ids = {"vehicle_id": vid, "limit": 60}, []
    while True:
        full = get_data(vehicle, "/api/records", **opts)
        small = get_data(vehicle, "/api/records", **opts, compact=True)
        assert full["next"] == small["next"]
        assert len(small["items"]) == len(full["items"])
        assert small["month_km"] == {p["occurred_at"][:7]: km[p["occurred_at"][:7]] for p in full["items"]}
        for a, b in zip(small["items"], full["items"]):
            assert "note" not in a and "sub_items" not in a and a["created_by"] == b["created_by"]
            assert all(b[key] == val for key, val in a.items())
            ids.append((a["type"], a["id"]))
        if not full["next"]:
            break
        opts["cursor"] = full["next"]
    assert len(ids) == len(set(ids)) == 129
    url = "/api/stats/energy"
    full = get_data(vehicle, url, vehicle_id=vid)
    small = get_data(vehicle, url, vehicle_id=vid, compact=True)
    assert small["totals"] == full["totals"]
    assert small["months"] == [{k: m[k] for k in ("month", "mileage", "energy_cost_per_km")} for m in full["months"]]
    assert small["charging"]["sample_count"] == len(full["charging"]["samples"])
    assert "samples" not in small["charging"]
    for kind in ("elec", "fuel"):
        valid = [s for s in full["segments"][kind] if s["status"] == "ok" and s["kind"] == "drive"
                 and not s["excluded"] and s["per100"] is not None]
        assert small["trends"][kind] == [{k:s[k] for k in ("start_ts", "end_ts", "quality", "distance", "per100")} for s in valid]
    combined = [s for s in full["segments"]["combined"] if s["status"] == "ok"]
    assert len(combined) > 12 and small["combined_count"] == len(combined)
    assert [s["end_id"] for s in small["segments"]["combined"]] == [s["end_id"] for s in combined[-12:]]
    segments = full["segments"]["fuel"] + full["segments"]["elec"]
    expected = sorted(reversed(segments), key=lambda s:s["end_ts"], reverse=True)[:40]
    assert len(small["recent_segments"]) == 40
    for brief, original in zip(small["recent_segments"], expected):
        assert "record_ids" not in brief and all(original[k] == v for k, v in brief.items())
    assert len(json.dumps(small)) < len(json.dumps(full)) * .6

def test_cache_invalidation_is_scoped_and_membership_rejoin_is_a_new_grant(vehicle, make_user):
    peer = make_user("scope")
    vid = vehicle.vid
    path = f"/api/stats/overview?vehicle_id={vid}"
    headers = {"If-None-Match": vehicle.get(path).headers["etag"]}
    vehicle.put("/api/auth/settings", json={"theme": "dark"}).raise_for_status()
    other = peer.post("/api/vehicles", json={"name": "Unrelated", "energy_type": "ice"})
    other.raise_for_status()
    peer.post("/api/expenses", json={"vehicle_id": other.json()["id"], "amount_cents": 125,
                                     "category": "parking", "occurred_at": "2026-05-01T08:00"}).raise_for_status()
    assert vehicle.get(path, headers=headers).status_code == 304
    membership = f"/api/vehicles/{vid}/members"
    def grant():
        vehicle.post(membership, json={"username": peer.username, "role": "viewer"}).raise_for_status()
        return next(v["cache_scope"] for v in get_data(peer, "/api/bootstrap")["vehicles"] if v["id"] == vid)
    first = grant()
    peer_tag = peer.get(path).headers["etag"]
    vehicle.delete(f"{membership}/{peer.uid}").raise_for_status()
    assert peer.get(path, headers={"If-None-Match": peer_tag}).status_code == 404
    assert grant() != first
    assert peer.get(path, headers={"If-None-Match": peer_tag}).status_code == 200


def test_bell_count_matches_detail_without_building_ledgers(vehicle, make_user):
    vid = vehicle.vid
    stranger = make_user("independent")
    now = datetime.now()
    today = now.date()
    with SessionLocal.begin() as db:
        db.add_all([
            Record(vehicle_id=vid, kind="snapshot", occurred_at=now-timedelta(days=10), odometer_km=100),
            Expense(vehicle_id=vid, category="other", occurred_at=now, amount_cents=0, odometer_km=200),
            Record(vehicle_id=vid, kind="snapshot", occurred_at=now, odometer_km=5000, odometer_estimated=True),
            Record(vehicle_id=vid, kind="charge", occurred_at=now, odometer_km=6000, status="in_progress"),
            Record(vehicle_id=vid, kind="snapshot", occurred_at=now, odometer_km=7000, deleted_at=now),
            Reminder(vehicle_id=vid, title="mileage", due_odometer_km=240, lead_km=40),
            Reminder(vehicle_id=vid, title="not yet", due_odometer_km=260, lead_km=40),
            Reminder(vehicle_id=vid, title="inactive", due_date=today, is_active=False),
            Reminder(owner_user_id=vehicle.uid, title="personal", due_date=today),
            Reminder(owner_user_id=stranger.uid, title="not mine", due_date=today),
        ])
        muted = Reminder(vehicle_id=vid, title="muted", due_date=today)
        db.add(muted)
        db.flush()
        db.add(ReminderMute(reminder_id=muted.id, user_id=vehicle.uid))
    with select_count() as q:
        count = get_data(vehicle, "/api/reminders/due", count_only=True)
    full = get_data(vehicle, "/api/reminders/due")
    assert count == {"count": full["count"]} == {"count": 2}
    assert len(q) <= 5
    assert all("FROM segment_marks" not in stmt and "FROM period_summaries" not in stmt for stmt in q)
    mileage = next(r for r in full["items"] if r["title"] == "mileage")
    assert mileage["current_odo"] == 200 and mileage["km_left"] == 40
