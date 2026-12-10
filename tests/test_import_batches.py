"""A receipt outlives the toast, is vehicle-scoped, and never exposes row fingerprints."""
import json
from datetime import datetime, timezone

from app.database import SessionLocal, set_setting


def test_batch_receipt_survives_reload_and_undo(vehicle, make_user):
    c, v = vehicle, vehicle.vid
    other = make_user("batch_viewer")
    c.post(f"/api/vehicles/{v}/members", json={"username": other.username, "role": "viewer"}).raise_for_status()
    parts = {"app": "voltane", "version": 2, "expenses": [
        {"category": "parking", "amount_cents": 750, "occurred_at": "2026-06-07T10:00"}]}
    result = c.post("/api/import", params={"vehicle_id": v},
                    files={"file": ("example.json", json.dumps(parts), "application/json")})
    result.raise_for_status()
    batch = result.json()["batch"]
    url = f"/api/import/batches?vehicle_id={v}"
    receipt = c.get(url)
    receipt.raise_for_status()
    assert receipt.headers["cache-control"] == "no-store"
    row, = receipt.json()["items"]
    assert row["batch"] == batch and row["expenses"] == 1 and row["records"] == 0
    assert set(row) == {"batch", "created_at", "records", "expenses", "summaries", "reminders", "segment_marks"}
    assert datetime.fromisoformat(row["created_at"]).tzinfo is not None
    assert c.get(url).json() == receipt.json()
    assert other.get(url).status_code == 403
    assert c.get(url, headers={"X-Voltane-Account": str(other.uid)}).status_code == 409
    c.post(f"/api/vehicles/{v}/archive", json={"archived": True}).raise_for_status()
    assert c.get(url).status_code == 200
    assert c.delete(f"/api/import/{batch}", params={"vehicle_id": v}).status_code == 403
    assert c.post("/api/import", params={"vehicle_id": v},
                  files={"file": ("example.json", json.dumps(parts))}).status_code == 403
    c.post(f"/api/vehicles/{v}/archive", json={"archived": False}).raise_for_status()
    assert c.delete(f"/api/import/{batch}", params={"vehicle_id": v}).json()["expenses"] == 1
    assert c.get(url).json() == {"items": [], "next_offset": None}


def test_batch_pages_include_legacy_receipts_only_for_this_vehicle(vehicle):
    vid = vehicle.vid
    manifest = dict(records=[], expenses=[], reminders=[], summaries=[])
    with SessionLocal() as db:
        for i in range(14):
            record = dict(manifest)
            if i:
                record["_created_at"] = datetime(2026, 7, i, tzinfo=timezone.utc).isoformat()
            set_setting(db, f"import:{vid}:{i:024x}", json.dumps(record))
        set_setting(db, f"import:{vid}0:another", json.dumps(manifest))
        db.commit()
    get = lambda offset: vehicle.get("/api/import/batches", params={"vehicle_id": vid, "offset": offset})
    first, last = get(0).json(), get(12).json()
    assert first["next_offset"] == 12 and len(first["items"]) == 12
    assert last["next_offset"] is None and len(last["items"]) == 2
    assert last["items"][-1]["created_at"] is None
    ids = [r["batch"] for r in first["items"] + last["items"]]
    assert ids == [f"{i:024x}" for i in reversed(range(14))]
    assert get(-1).status_code == 422
