"""汇总预检只算不写；保存必须认领用户核对时的那个账本版本。"""
from datetime import date

import pytest

from app.routers import stats


def rec(c, **body):
    r = c.post("/api/records", json={"vehicle_id": c.vid, "kind": "fuel", "occurred_at": "2026-09-01T08:00", **body})
    assert r.status_code == 200, r.text
    return r.json()["record"]


def expense(c, **body):
    r = c.post("/api/expenses", json={"vehicle_id": c.vid, "category": "parking", **body})
    assert r.status_code == 200, r.text
    return r.json()


def version(c):
    return c.get(f"/api/vehicles/{c.vid}").json()["data_version"]


def seed(c):
    """一个满到满区间；后端的整账汇总一旦覆盖它，它就不再单独计算。"""
    rec(c, occurred_at="2026-03-01T08:00", odometer_km=1000, fuel_liters=40, amount_cents=30000, fuel_is_full=True)
    rec(c, occurred_at="2026-03-20T08:00", odometer_km=1500, fuel_liters=30, amount_cents=22500, fuel_is_full=True)


BODY = {"start_date": "2026-03-01", "end_date": "2026-03-31", "mode": "total",
        "fuel_liters": 75, "fuel_cents": 56250}
EMPTY_PERIOD = {"start_date": "2026-05-01", "end_date": "2026-05-31", "mode": "total",
                "fuel_liters": 10, "fuel_cents": 7500}


def preview(c, body=BODY, **extra):
    r = c.post("/api/summaries/preview", json={"vehicle_id": c.vid, **body, **extra})
    assert r.status_code == 200, r.text
    return r.json()


def summaries(c):
    r = c.get("/api/summaries", params={"vehicle_id": c.vid})
    assert r.status_code == 200, r.text
    return r.json()


def test_preview_reports_reviewed_version_without_persisting(vehicle):
    c = vehicle
    seed(c)
    before = version(c)
    first = preview(c)
    assert first["ledger_version"] == before
    assert isinstance(first["new_incomplete"], int) and first["new_incomplete"] >= 1
    assert summaries(c) == []
    assert version(c) == before
    # 同一输入再算一次结果不变：预检既不写汇总行，也不让账本版本漂移。
    assert preview(c) == first
    assert preview(c, EMPTY_PERIOD)["new_incomplete"] == 0


def test_stale_preview_cannot_save_a_newer_ledger(vehicle):
    c = vehicle
    seed(c)
    p = preview(c)
    rec(c, kind="snapshot", occurred_at="2026-03-25T08:00", odometer_km=1600, fuel_level_before_pct=60)
    assert version(c) > p["ledger_version"]
    stale = c.post("/api/summaries", params={"ledger_version": p["ledger_version"]}, json={"vehicle_id": c.vid, **BODY})
    assert stale.status_code == 409
    assert "重新核对" in stale.json()["detail"]
    assert summaries(c) == []
    fresh = preview(c)
    saved = c.post("/api/summaries", params={"ledger_version": fresh["ledger_version"]},
                   json={"vehicle_id": c.vid, **BODY})
    assert saved.status_code == 200, saved.text
    assert len(summaries(c)) == 1


def test_stale_edit_leaves_the_existing_summary_untouched(vehicle):
    c = vehicle
    seed(c)
    s = c.post("/api/summaries", json={"vehicle_id": c.vid, **BODY}).json()
    p = preview(c, editing_id=s["id"], version=s["version"])
    assert p["ledger_version"] == version(c)
    changed = c.put(f"/api/summaries/{s['id']}", json={"vehicle_id": c.vid, **BODY, "note": "同事改过",
                                                         "version": s["version"]})
    assert changed.status_code == 200, changed.text
    refused = c.put(f"/api/summaries/{s['id']}", params={"ledger_version": p["ledger_version"]},
                    json={"vehicle_id": c.vid, **BODY, "fuel_liters": 71, "note": "我的改法",
                          "version": changed.json()["version"]})
    assert refused.status_code == 409
    kept = summaries(c)[0]
    assert (kept["note"], kept["fuel_liters"], kept["version"]) == ("同事改过", 75, changed.json()["version"])


def test_preview_edit_rejects_a_summary_changed_meanwhile(vehicle):
    c = vehicle
    seed(c)
    s = c.post("/api/summaries", json={"vehicle_id": c.vid, **BODY}).json()
    c.put(f"/api/summaries/{s['id']}", json={"vehicle_id": c.vid, **BODY, "note": "同事改过",
                                                "version": s["version"]})
    r = c.post("/api/summaries/preview", json={"vehicle_id": c.vid, **BODY, "editing_id": s["id"],
                                               "version": s["version"]})
    assert r.status_code == 409


def test_clients_without_a_version_keep_the_old_save_contract(vehicle):
    c = vehicle
    seed(c)
    before = version(c)
    r = c.post("/api/summaries", json={"vehicle_id": c.vid, **BODY})
    assert r.status_code == 200, r.text
    assert version(c) == before + 1


@pytest.fixture
def fixed_today(monkeypatch):
    monkeypatch.setattr(stats, "_today", lambda: date(2026, 11, 25))


def test_zero_amount_expense_and_snapshot_are_not_an_empty_year(vehicle, fixed_today):
    c = vehicle

    def report(year):
        r = c.get("/api/stats/yearly-report", params={"vehicle_id": c.vid, "year": year})
        assert r.status_code == 200, r.text
        return r.json()

    assert report(2019)["has_activity"] is False
    expense(c, occurred_at="2025-06-01T08:00", amount_cents=0)
    zero = report(2025)
    assert zero["has_activity"] is True
    assert (zero["report"]["total_cents"], zero["top_item"]) == (0, None)
    rec(c, kind="snapshot", occurred_at="2024-02-02T08:00", odometer_km=100)
    assert report(2024)["has_activity"] is True
