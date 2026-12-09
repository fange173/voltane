import json
from secrets import token_urlsafe

import pytest

from app import auth
from tests.conftest import PHEV


def fixture_record(c, vehicle, day, odo):
    r = c.post("/api/records", json={"vehicle_id": vehicle, "kind": "fuel",
        "occurred_at": f"2099-01-{day:02d}T08:12:34", "odometer_km": odo, "fuel_liters": 18,
        "fuel_is_full": True, "amount_cents": 12800})
    assert r.status_code == 200
    return r.json()["record"]["id"]


def transfer(c, dst, data):
    return c.post("/api/import", params={"vehicle_id": dst},
                  files={"file": ("sample.json", json.dumps(data), "application/json")})


def dump(c, src):
    r = c.get("/api/export", params={"vehicle_id": src, "format": "json"})
    assert r.status_code == 200
    return r.json()


def test_v2_roundtrip_authorship_marks_and_modified_undo(vehicle, make_user):
    c, src = vehicle, vehicle.vid
    writer = make_user("writer")
    invite = c.post(f"/api/vehicles/{src}/invites", json={"role": "editor"}).json()["code"]
    assert writer.post(f"/api/invites/{invite}/accept").status_code == 200
    first = fixture_record(c, src, 1, 10000)
    last = fixture_record(writer, src, 8, 10400)
    assert writer.post("/api/expenses", json={"vehicle_id": src, "category": "parking", "amount_cents": 300,
        "occurred_at": "2099-01-08T08:13:35"}).status_code == 200
    setting = {"vehicle_id": src, "start_record_id": first, "end_record_id": last,
               "energy": "fuel", "tag": "abnormal", "excluded": True, "note": "原始标记"}
    assert c.patch("/api/segments", json=setting).status_code == 200
    data = dump(c, src)
    assert data["version"] == 2 and data["records"][1]["created_by"]["username"] == writer.username
    assert data["records"][1]["occurred_at"].endswith(":34")
    dst = c.post("/api/vehicles", json={**PHEV, "name": "gltest_迁移"}).json()["id"]
    res = transfer(c, dst, data)
    assert res.status_code == 200 and res.json()["segment_marks"] == 1
    after = dump(c, dst)
    start, end = [r["id"] for r in after["records"]]
    mark = after["segment_marks"][0]
    assert start != first and end != last
    assert {k: mark[k] for k in ("start_record_id", "end_record_id", "note", "excluded")} == {
        "start_record_id": start, "end_record_id": end, "note": "原始标记", "excluded": True}
    assert after["records"][0]["created_by"]["id"] == c.uid
    assert after["records"][1]["created_by"]["id"] is None
    assert after["expenses"][0]["created_by"]["username"] == writer.username
    items = c.get("/api/records", params={"vehicle_id": dst}).json()["items"]
    assert any(i["created_by"]["username"] == writer.username for i in items)
    # 身份不能随着历史署名迁移，记录人原先不能访问的车辆仍不允许查看。
    assert writer.get("/api/records", params={"vehicle_id": dst}).status_code == 404
    detail = c.get(f"/api/records/{end}").json()
    assert any(s["energy"] == "fuel" and s["excluded"] for s in detail["segments"])
    assert c.patch("/api/segments", json={**mark, "vehicle_id": dst, "note": "人工调整"}).status_code == 200
    undo = c.delete(f"/api/import/{res.json()['batch']}", params={"vehicle_id": dst}).json()
    assert undo["records"] == 0 and undo["expenses"] == 1
    assert dump(c, dst)["segment_marks"][0]["note"] == "人工调整"


def test_invalid_mark_rolls_back_whole_import_and_clean_undo(vehicle):
    c, v = vehicle, vehicle.vid
    data = {"app": "voltane", "version": 2,
            "records": [{"id": i, "kind": "fuel", "occurred_at": f"2099-05-0{i}T08:00",
                         "odometer_km": 1000 + 200*i, "fuel_liters": 10, "fuel_is_full": True} for i in (1, 2)],
            "segment_marks": [{"start_record_id": 1, "end_record_id": 999, "energy": "fuel", "excluded": True}]}
    assert transfer(c, v, data).status_code == 400
    assert not dump(c, v)["records"]
    data["segment_marks"][0]["end_record_id"] = 2
    r = transfer(c, v, data).json()
    assert r["records"] == 2 and r["segment_marks"] == 1
    assert c.delete(f"/api/import/{r['batch']}", params={"vehicle_id": v}).json()["records"] == 2
    assert not dump(c, v)["segment_marks"]


def test_replay_checks_user_and_current_vehicle_permission(vehicle, make_user):
    c, v = vehicle, vehicle.vid
    other = make_user("offline")
    invite = c.post(f"/api/vehicles/{v}/invites", json={"role": "editor"}).json()["code"]
    assert other.post(f"/api/invites/{invite}/accept").status_code == 200
    body = {"vehicle_id": v, "kind": "fuel", "occurred_at": "2099-02-03T16:30",
            "fuel_liters": 10, "client_id": "gltest-" + token_urlsafe(12)}
    r = other.post("/api/records", json=body, headers={"X-Voltane-Account": str(c.uid)})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "account_changed"
    assert c.put(f"/api/vehicles/{v}/members/{other.uid}", json={"role": "viewer"}).status_code == 200
    assert other.post("/api/records", json=body, headers={"X-Voltane-Account": str(other.uid)}).status_code == 403
    assert not dump(c, v)["records"]


@pytest.mark.parametrize(("endpoint", "key", "data"), [
    ("records", "record", {"kind": "fuel", "fuel_liters": 10}),
    ("expenses", "expense", {"category": "parking", "amount_cents": 300}),
])
def test_replay_never_confirms_a_deleted_entry(vehicle, endpoint, key, data):
    c = vehicle
    url = f"/api/{endpoint}"
    body = dict(data, vehicle_id=c.vid, occurred_at="2099-04-13T08:12", client_id="gltest-" + token_urlsafe(12))
    created = c.post(url, json=body)
    assert created.status_code == 200
    rid = created.json()[key]["id"]
    assert c.post(url, json=body).json()["replayed"] is True
    assert c.delete(f"{url}/{rid}").status_code == 200
    rejected = c.post(url, json=body)
    assert rejected.status_code == 409 and rejected.json()["detail"]["code"] == "entry_deleted"
    assert c.get(f"{url}/{rid}").status_code == 404
    assert c.post(f"{url}/{rid}/restore").status_code == 200
    replay = c.post(url, json=body).json()
    assert replay["replayed"] and replay[key]["id"] == rid


def test_insurance_dates_are_optional_but_must_be_ordered(vehicle):
    c = vehicle
    body = {"vehicle_id": c.vid, "occurred_at": "2099-04-13T08:12", "category": "insurance", "amount_cents": 800}
    invalid = c.post("/api/expenses", json={**body, "period_start": "2099-05-01", "period_end": "2099-04-30"})
    assert invalid.status_code == 422 and "止期不能早于起期" in invalid.text
    good = c.post("/api/expenses", json=body).json()
    assert good["expense"]["period_end"] is None and good["insurance_reminder"] is None
    assert len(dump(c, c.vid)["expenses"]) == 1


def test_signing_key_required(monkeypatch):
    for value in ("", "short", "change-me-to-a-long-random-secret"):
        monkeypatch.setattr(auth, "SECRET_KEY", value)
        with pytest.raises(RuntimeError):
            auth.validate_signing_key()
    monkeypatch.setattr(auth, "SECRET_KEY", token_urlsafe(32))
    auth.validate_signing_key()


def test_incompatible_target_does_not_silently_drop_an_effective_exclusion(vehicle):
    c, src = vehicle, vehicle.vid
    first, last = fixture_record(c, src, 1, 10000), fixture_record(c, src, 8, 10400)
    mark = {"start_record_id": first, "end_record_id": last, "vehicle_id": src,
            "energy": "fuel", "tag": "abnormal", "excluded": True}
    assert c.patch("/api/segments", json=mark).status_code == 200
    data = dump(c, src)
    assert data["segment_marks"][0]["active"] is True
    dst = c.post("/api/vehicles", json={**PHEV, "name": "gltest_已记账"}).json()["id"]
    between = fixture_record(c, dst, 4, 10200)
    refusal = transfer(c, dst, data)
    assert refusal.status_code == 409 and "本批未导入" in refusal.json()["detail"]
    assert [r["id"] for r in dump(c, dst)["records"]] == [between]


def test_v4_migration_preserves_rows_and_is_repeatable():
    from sqlalchemy import create_engine, text
    from app.database import _migrate_v4

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        for table in ("records", "expenses"):
            conn.execute(text(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, note TEXT)"))
            conn.execute(text(f"INSERT INTO {table} VALUES (2099, 'gltest_keep')"))
        _migrate_v4(conn)
        _migrate_v4(conn)
        for table in ("records", "expenses"):
            assert conn.execute(text(f"SELECT id, note, origin_author FROM {table}")).one() == (2099, "gltest_keep", None)
    engine.dispose()
