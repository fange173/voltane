"""
stats.py — 概览、能耗、花费、里程、日历、月报、年报
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, timedelta
import hashlib
import json
from heapq import nlargest
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.encoders import jsonable_encoder
from sqlalchemy import case, func, or_, select
from sqlalchemy.orm import Session

from app.access import my_vehicle_ids, read_snapshot, require_vehicle
from app.auth import get_current_user
from app.constants import EXPENSE_CATEGORIES
from app.database import Expense, Record, ReportRevision, User, Vehicle, get_db, localnow
from app.engine.aggregate import (
    avg_daily_km,
    cash_and_qty,
    data_span,
    delivery_index,
    energy_spend_per_km,
    energy_totals,
    latest_energy,
    latest_pair,
    ledger_fuel_range,
    mileage,
    mileage_known,
    month_bounds,
    months_between,
    odo_observations,
    period_observations,
    period_report,
    rough,
    segment_dict,
    since_last_full,
)
from app.insights import latest_odo_of, pending_items
from app.routers.expenses import collect_reminders
from app.routers.records import _attach_users, _badges
from app.services import expense_dict, iso, load_expenses, load_ledger, record_dict, vehicle_dict

# Derive a stable namespace per backend build, including calculation and serialization changes.
_REPORT_BUILD = hashlib.sha256(b"".join(
    hashlib.sha256(p.read_bytes()).digest() for p in sorted(Path(__file__).resolve().parents[1].rglob("*.py"))
)).hexdigest()[:20]


router = APIRouter(prefix="/api/stats", tags=["stats"], dependencies=[Depends(read_snapshot)])

MAINT = ("maintenance", "repair", "tires")
MIN_COMPARISON_KM = 100


def _today() -> date:
    return localnow().date()


def _elapsed_month(year: int, month: int, today: date) -> tuple:
    start, end = month_bounds(year, month)
    previous_end = start - timedelta(days=1)
    previous_start = previous_end.replace(day=1)
    if start <= today <= end:
        end = today
        previous_end = min(previous_end, previous_start + (end - start))
    return start, end, previous_start, previous_end


def resolve_range(rng: str, d_from: Optional[date], d_to: Optional[date], span: Optional[tuple]) -> tuple:
    """返回 (d0, d1, prev_d0, prev_d1)；prev 用于和上一周期对比。"""
    t = _today()
    if rng == "month":
        return _elapsed_month(t.year, t.month, t)
    if rng == "30d":
        d0 = t - timedelta(days=29)
        return d0, t, d0 - timedelta(days=30), d0 - timedelta(days=1)
    if rng == "year":
        previous_start = date(t.year - 1, 1, 1)
        previous_end = date(t.year - 1, t.month, 1) + timedelta(days=t.day - 1)
        if previous_end.month != t.month:
            previous_end -= timedelta(days=1)
        return date(t.year, 1, 1), t, previous_start, previous_end
    if rng == "custom" and d_from and d_to:
        return d_from, d_to, None, None
    if span:
        return span[0], max(span[1], t), None, None
    return t, t, None, None


def _spark(segs, n=10) -> list:
    pts = [s for s in segs if s.status == "ok" and s.kind == "drive" and not s.excluded and s.per100 is not None]
    return [{"ts": iso(s.end_ts), "per100": round(s.per100, 2), "quality": s.quality} for s in pts[-n:]]


def _history(led, v: Vehicle, exps) -> Optional[dict]:
    """「提车至今」卡片：总里程、总花费、粗略能耗。没有提车记录时改为「记账以来」，
    记账起点之前的历史汇总单独列出，不混进每公里成本（那段里程未知）。"""
    di = delivery_index(led)
    if di is None:
        return None
    start = led.points[di]
    d0 = start.ts.date()
    has_delivery = start.rec.snapshot_tag == "delivery"
    before_cents = 0
    for sm in led.summaries:
        if sm.end < d0:
            d = led.summary_diffs.get(sm.id, {})
            before_cents += (d.get("fuel_cents") or 0) + (d.get("elec_cents") or 0)
    t = _today()
    rep = period_report(led, exps, d0, t, v.initial_odometer_km)
    out = {
        "since": d0.isoformat(),
        "days": (t - d0).days,
        "mileage": rep["mileage"],
        "mileage_known": rep["mileage_known"],
        "energy_cost_missing": rep["energy_cost_missing"],
        "total_cents": rep["total_cents"],
        "energy_cents": rep["energy_cents"],
        "total_cost_per_km": rep["total_cost_per_km"],
        "energy_cost_per_km": rep["energy_cost_per_km"],
        "has_summary": bool(led.summaries),
        "scope": "delivery" if has_delivery else "ledger",
        "summary_before_cents": before_cents,
    }
    if led.params.has_fuel:
        out["fuel"] = rough(led, "fuel", di)
    if led.params.has_elec:
        out["elec"] = rough(led, "elec", di)
    return out


def _not_modified(request: Request, db: Session, user: User, vids: list[int]) -> Optional[Response]:
    """Call AFTER access checks, BEFORE loading ledger/expenses or serializing a report."""
    rev = ReportRevision
    rows = db.execute(select(rev.scope, rev.subject, func.hex(rev.token)).where(or_(
        (rev.scope == "u") & (rev.subject == user.id), (rev.scope == "v") & rev.subject.in_(vids)
    )).order_by(rev.scope, rev.subject)).all()
    headers = {"Cache-Control": "private, no-cache", "Vary": "Cookie, Authorization, X-Voltane-Account"}
    request.state.report_headers = headers
    if len(rows) != len(vids) + 1:
        return None  # Missing stamp: serve current data, never a false 304.
    key = [_REPORT_BUILD, [tuple(row) for row in rows], _today().isoformat(), request.url.path, request.url.query]
    digest = hashlib.sha256(json.dumps(key, separators=(",", ":")).encode()).hexdigest()
    headers["ETag"] = f'W/"{digest}"'
    tags = {t.strip().removeprefix("W/") for t in request.headers.get("if-none-match", "").split(",")}
    if "*" in tags or f'"{digest}"' in tags:
        return Response(status_code=304, headers=headers)
    return None


def _etag_json(request: Request, payload: dict) -> Response:
    raw = json.dumps(jsonable_encoder(payload), separators=(",", ":"), ensure_ascii=False)
    return Response(raw, media_type="application/json", headers=request.state.report_headers)


@router.get("/overview")
def overview(vehicle_id: int, request: Request, range: str = "month", user: User = Depends(get_current_user),
             db: Session = Depends(get_db)):
    v, role = require_vehicle(db, user, vehicle_id)
    if (cached := _not_modified(request, db, user, [v.id])) is not None:
        return cached
    led = load_ledger(db, v)
    exps = load_expenses(db, v.id)
    d0, d1, p0, p1 = resolve_range(range, None, None, data_span(led, exps))
    rep = period_report(led, exps, d0, d1, v.initial_odometer_km)
    prev = period_report(led, exps, p0, p1, v.initial_odometer_km) if p0 else None
    obs = odo_observations(led, exps)
    latest = {}
    if led.params.has_fuel:
        latest["fuel"] = latest_energy(led, "fuel")
        recent = ledger_fuel_range(led)
        if recent:
            latest["ledger_fuel_range"] = recent
    if led.params.has_elec:
        latest["elec"] = latest_energy(led, "elec")
        latest["elec_totals"] = rep["elec"]
    if led.params.has_fuel and led.params.has_elec:
        pair = latest_pair(led)
        if pair:
            latest_odo = latest_odo_of(obs, v)
            pair["uncovered_km"] = round(max(0, latest_odo - pair["end_odo"]), 1) if latest_odo is not None else None
            latest["combined"] = pair
    in_progress = db.scalars(select(Record).where(Record.vehicle_id == v.id, Record.status == "in_progress",
                                                  Record.deleted_at.is_(None)).order_by(Record.occurred_at.desc()))
    recent = list(db.scalars(select(Record).where(Record.vehicle_id == v.id, Record.deleted_at.is_(None),
                                                  Record.status == "done")
                             .order_by(Record.occurred_at.desc(), Record.id.desc()).limit(4)))
    recent_exp = list(db.scalars(select(Expense).where(Expense.vehicle_id == v.id, Expense.deleted_at.is_(None))
                                 .order_by(Expense.occurred_at.desc()).limit(4)))
    badges = _badges(led)
    items = [{"type": "record", **record_dict(r), "badges": badges.get(r.id, [])} for r in recent]
    items += [{"type": "expense", **expense_dict(e)} for e in recent_exp]
    items.sort(key=lambda x: (x["occurred_at"], x["id"]), reverse=True)
    items = items[:4]
    _attach_users(db, items)
    current_odo, daily_km = latest_odo_of(obs, v), avg_daily_km(obs, _today())
    reminders = collect_reminders(db, user, v.id, active_only=True, known_ctx={v.id: (current_odo, daily_km)})[:3]
    payload = {
        "vehicle": vehicle_dict(v, role),
        "range": {"key": range, "from": d0.isoformat(), "to": d1.isoformat()},
        "period": rep,
        "prev": prev,
        "latest": latest,
        "spark": {"fuel": _spark(led.fuel_segments), "elec": _spark(led.elec_segments)},
        "since_last_full": since_last_full(led) if led.params.has_fuel else None,
        "history": _history(led, v, exps),
        "in_progress": [record_dict(r) for r in in_progress],
        "pending": pending_items(db, v, user, led)[:5],
        "reminders": reminders,
        "recent": items,
        "latest_odo": current_odo,
        "daily_km": daily_km,
        "record_count": len(led.records),
        "k": led.calib.k,
    }
    return _etag_json(request, payload)


@router.get("/segments")
def segments(vehicle_id: int, energy: str = "elec", user: User = Depends(get_current_user),
             db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    led = load_ledger(db, v)
    segs = {"fuel": led.fuel_segments, "elec": led.elec_segments, "combined": led.combined_segments}.get(energy)
    if segs is None:
        raise HTTPException(400, "energy 不正确")
    return [segment_dict(s, led.params.kwh_per_l) for s in reversed(segs)]


def _months(d0: date, d1: date) -> list:
    if d0 > d1:
        return []
    ranges = []
    for year, month in months_between(d0, d1):
        start, end = month_bounds(year, month)
        ranges.append((max(start, d0), min(end, d1)))
    return ranges


def _clamp_from(date_from: Optional[date], first: date) -> date:
    """范围起点不早于有数据的第一个月，图表不画前面的空月份。"""
    start = first.replace(day=1)
    return max(date_from, start) if date_from else first


def _energy_segments(led, d0, d1, compact):
    parts = {name: [s for s in segs if d0 <= s.end_ts.date() <= d1] for name, segs in (
        ("fuel", led.fuel_segments), ("elec", led.elec_segments), ("combined", led.combined_segments))}
    if not compact:
        return {"segments": {name: [segment_dict(s, led.params.kwh_per_l) for s in segs]
                             for name, segs in parts.items()}}

    def trend(s):
        return {"start_ts": iso(s.start_ts), "end_ts": iso(s.end_ts), "distance": s.distance,
                "quality": s.quality, "per100": round(s.per100, 2)}

    def brief(s):
        row = segment_dict(s, led.params.kwh_per_l)
        for unused in ("record_ids", "start_odo", "end_odo", "drive_base100", "err100", "cost_cents", "subsegments",
                       "subsegment_balance", "subsegment_remainder"):
            row.pop(unused, None)
        return row

    trends = {name: [trend(s) for s in parts[name] if s.status == "ok" and s.kind == "drive"
                     and not s.excluded and s.per100 is not None] for name in ("fuel", "elec")}
    # Reverse the input first to retain the existing list's tie order for the same displayed minute.
    rows = list(reversed(parts["fuel"] + parts["elec"]))

    def recent(segs):
        return [brief(s) for s in nlargest(40, segs, key=lambda s: iso(s.end_ts))]

    def usable(s):
        return s.valid and (s.kind != "idle" or s.attributed_idle is not None)

    filtered = {
        "valid": recent(s for s in rows if usable(s) and not s.excluded),
        "idle": recent(s for s in rows if s.kind == "idle"),
        "review": recent(s for s in rows if not usable(s) or s.anomaly or s.idle_capped),
    }
    combined = [s for s in parts["combined"] if s.status == "ok"]
    return {"trends": trends, "recent_segments": recent(rows), "filtered_segments": filtered,
            "combined_count": len(combined), "segments": {"combined": [brief(s) for s in combined[-12:]]}}


@router.get("/energy")
def energy(vehicle_id: int, request: Request, date_from: Optional[date] = None, date_to: Optional[date] = None,
           compact: bool = False, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    if (cached := _not_modified(request, db, user, [v.id])) is not None:
        return cached
    led = load_ledger(db, v)
    exps = load_expenses(db, v.id)
    span = data_span(led, exps)
    if not span:
        return _etag_json(request, {"months": [], "segments": {}, "totals": {"fuel": None, "elec": None},
                                    "charging": None, "calibration": None, **({"trends": {"fuel": [], "elec": []},
                                    "recent_segments": [], "combined_count": 0} if compact else {})})
    d0 = _clamp_from(date_from, span[0])
    d1 = date_to or _today()
    obs, initial = period_observations(led, exps, v.initial_odometer_km)
    months = []
    for m0, m1 in _months(d0, d1):
        if compact:
            km = mileage(obs, m0, m1, initial)
            months.append({"month": m0.strftime("%Y-%m"), "mileage": km,
                           "energy_cost_per_km": energy_spend_per_km(cash_and_qty(led, exps, m0, m1), km)})
            continue
        rep = period_report(led, exps, m0, m1, v.initial_odometer_km)
        months.append({
            "month": m0.strftime("%Y-%m"),
            "mileage": rep["mileage"],
            "fuel": rep["fuel"],
            "elec": rep["elec"],
            "combined": rep["combined"],
            "energy_cost_per_km": rep["energy_cost_per_km"],
        })
    series = _energy_segments(led, d0, d1, compact)
    totals = {
        "fuel": energy_totals(led.fuel_segments, d0, d1, obs) if led.params.has_fuel else None,
        "elec": energy_totals(led.elec_segments, d0, d1, obs) if led.params.has_elec else None,
    }
    charging = None
    if led.params.has_elec:
        by_type = defaultdict(lambda: {"kwh": 0.0, "priced_kwh": 0.0, "priced_cents": 0, "cents": 0, "count": 0})
        soc_start = [0] * 10
        for r in led.records:
            if r.kind != "charge" or not d0 <= r.ts.date() <= d1:
                continue
            t = by_type["dc" if r.charge_type == "super" else (r.charge_type or "home")]
            t["kwh"] += r.charge_kwh or 0
            if r.cost_cents is not None:
                t["cents"] += r.cost_cents
                if (r.charge_kwh or 0) > 0:
                    t["priced_kwh"] += r.charge_kwh
                    t["priced_cents"] += r.cost_cents
            t["count"] += 1
            if r.soc_before is not None:
                soc_start[min(int(r.soc_before // 10), 9)] += 1
        types = []
        for k, t in by_type.items():
            types.append({"type": k, "kwh": round(t["kwh"], 1), "cents": t["cents"], "count": t["count"],
                          "avg_price": round(t["priced_cents"] / 100 / t["priced_kwh"], 3) if t["priced_kwh"] > 0 else None})
        types.sort(key=lambda x: -x["kwh"])
        c = led.calib
        charging = {
            "types": types,
            "soc_start": soc_start,
            "k": c.k, "k_source": c.source, "k_ac": c.k_ac, "k_dc": c.k_dc, "capacity_est": c.capacity_est,
        }
        if compact:
            charging["sample_count"] = len(c.samples)
        else:
            charging["samples"] = [{"ts": iso(ts), "k": round(k, 4), "capacity_est": round(k * 90, 1), "type": ct}
                                   for _, k, ct, ts in sorted(c.samples, key=lambda s: s[3])]
    return _etag_json(request, {"from": d0.isoformat(), "to": d1.isoformat(), "months": months, **series,
            "totals": totals, "charging": charging, "energy_type": v.energy_type})


def _cost_vehicles(db: Session, user: User, vehicle_id: Optional[int]) -> list[Vehicle]:
    if vehicle_id:
        v, _ = require_vehicle(db, user, vehicle_id)
        return [v]
    return list(db.scalars(select(Vehicle).where(Vehicle.id.in_(my_vehicle_ids(db, user)))))


@router.get("/cost")
def cost(request: Request, vehicle_id: Optional[int] = None, date_from: Optional[date] = None, date_to: Optional[date] = None,
         user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    vehicles = _cost_vehicles(db, user, vehicle_id)
    if (cached := _not_modified(request, db, user, [v.id for v in vehicles])) is not None:
        return cached
    ctx = []
    spans = []
    for v in vehicles:
        led = load_ledger(db, v)
        exps = load_expenses(db, v.id)
        ctx.append((v.id, led, exps, *period_observations(led, exps, v.initial_odometer_km)))
        s = data_span(led, exps)
        if s:
            spans.append(s)
    if not spans:
        return _etag_json(request, {"months": [], "categories": [], "total_cents": 0})
    d0 = _clamp_from(date_from, min(s[0] for s in spans))
    d1 = date_to or _today()
    months = []
    cum = cumulative_missing = 0
    for m0, m1 in _months(d0, d1):
        row = {"month": m0.strftime("%Y-%m"), "fuel": 0, "elec": 0, "maintenance": 0, "insurance": 0, "other": 0,
               "summary": 0, "mileage": 0.0, "energy_cost_missing": 0}
        missing_km = False
        for _, led, exps, obs, initial_odo in ctx:
            rep = cash_and_qty(led, exps, m0, m1)
            km = mileage(obs, m0, m1, initial_odo)
            if rep["total_cents"] and not km and not mileage_known(obs, m0, m1, initial_odo):
                missing_km = True
            row["fuel"] += rep["fuel_cents"]
            row["elec"] += rep["elec_cents"]
            row["summary"] += rep["summary_cents"]
            row["energy_cost_missing"] += rep["energy_cost_missing"]
            row["mileage"] += km
            for cat, c in rep["categories"].items():
                key = "maintenance" if cat in MAINT else ("insurance" if cat == "insurance" else "other")
                row[key] += c
        row["total"] = row["fuel"] + row["elec"] + row["maintenance"] + row["insurance"] + row["other"]
        cum += row["total"]
        row["cumulative"] = cum
        cumulative_missing += row["energy_cost_missing"]
        row["cumulative_missing"] = cumulative_missing
        row["cost_per_km"] = (round(row["total"] / 100 / row["mileage"], 3)
                              if row["mileage"] >= 1 and not (missing_km or row["energy_cost_missing"]) else None)
        months.append(row)
    cats = defaultdict(lambda: {"cents": 0, "count": 0})
    places = defaultdict(lambda: {"count": 0, "priced_qty": 0.0, "priced_cents": 0, "cents": 0, "kind": None})
    prices = {"fuel": [], "elec": []}
    total_km = 0.0
    amort = energy_cost_missing = 0
    missing_km = False
    for vid, led, exps, obs, initial_odo in ctx:
        cq = cash_and_qty(led, exps, d0, d1)
        amort += cq["amortized_cents"]
        energy_cost_missing += cq["energy_cost_missing"]
        km = mileage(obs, d0, d1, initial_odo)
        total_km += km
        if cq["amortized_cents"] and not km and not mileage_known(obs, d0, d1, initial_odo):
            missing_km = True
        cats["fuel"]["cents"] += cq["fuel_cents"]
        cats["fuel"]["count"] += cq["fuel_count"]
        cats["elec"]["cents"] += cq["elec_cents"]
        cats["elec"]["count"] += cq["elec_count"]
        for cat, cents in cq["categories"].items():
            cats[cat]["cents"] += cents
        for r in led.records:
            if not d0 <= r.ts.date() <= d1:
                continue
            if r.extra_cents:
                cats["parking"]["count"] += 1
            if r.kind in ("fuel", "charge"):
                qty = (r.fuel_l if r.kind == "fuel" else r.charge_kwh) or 0
                if r.cost_cents is not None and qty > 0 and "paid_cents" not in r.estimated_fields:
                    prices["fuel" if r.kind == "fuel" else "elec"].append({
                        "ts": iso(r.ts), "price": round(r.cost_cents / 100 / qty, 3),
                        "group": r.fuel_grade if r.kind == "fuel" else ("dc" if r.charge_type == "super" else (r.charge_type or "home")),
                        "vehicle_id": vid})
                if r.place_name:
                    pl = places[(r.kind, r.place_name)]
                    pl["count"] += 1
                    if r.cost_cents is not None and qty > 0:
                        pl["priced_qty"] += qty
                        pl["priced_cents"] += r.cost_cents
                    pl["cents"] += r.cost_cents or 0
                    pl["kind"] = r.kind
        for e in exps:
            if d0 <= e.ts.date() <= d1:
                cats[e.category]["count"] += 1
    total = sum(c["cents"] for c in cats.values())
    cat_list = []
    labels = {"fuel": "加油", "elec": "充电", **EXPENSE_CATEGORIES}
    for k, c in cats.items():
        if c["cents"] <= 0 and c["count"] == 0:
            continue
        cat_list.append({"key": k, "label": labels.get(k, k), "cents": c["cents"], "count": c["count"],
                         "share": round(c["cents"] / total, 3) if total else None})
    cat_list.sort(key=lambda x: -x["cents"])
    place_list = [{"name": name, "kind": kind, "count": p["count"],
                   "avg_price": round(p["priced_cents"] / 100 / p["priced_qty"], 3) if p["priced_qty"] > 0 else None,
                   "cents": p["cents"]} for (kind, name), p in places.items()]
    place_list.sort(key=lambda x: -x["count"])
    return _etag_json(request, {
        "from": d0.isoformat(), "to": d1.isoformat(), "months": months, "categories": cat_list,
        "total_cents": total, "mileage": round(total_km, 1), "energy_cost_missing": energy_cost_missing,
        "cost_per_km": (round(amort / 100 / total_km, 3)
                        if total_km >= 1 and not (missing_km or energy_cost_missing) else None),
        "amortized_cents": amort,
        "places": place_list[:20], "prices": prices,
    })


@router.get("/mileage")
def mileage_stats(vehicle_id: int, request: Request, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    if (cached := _not_modified(request, db, user, [v.id])) is not None:
        return cached
    led = load_ledger(db, v)
    exps = load_expenses(db, v.id)
    obs, initial_odo = period_observations(led, exps, v.initial_odometer_km)
    span = data_span(led, exps)
    if not span:
        return _etag_json(request, {"months": [], "points": []})
    months = []
    by_month = {}
    for m0, m1 in _months(span[0], max(span[1], _today())):
        km = mileage(obs, m0, m1, initial_odo)
        by_month[(m0.year, m0.month)] = km
        months.append({"month": m0.strftime("%Y-%m"), "km": km, "days": (m1 - m0).days + 1})
    for m in months:
        y, mo = map(int, m["month"].split("-"))
        m["last_year"] = by_month.get((y - 1, mo))
    pts = []
    for t, o in obs:
        if not pts or pts[-1]["odo"] != o:
            pts.append({"ts": iso(t), "odo": o})
    total_days = max((obs[-1][0].date() - obs[0][0].date()).days, 1) if len(obs) > 1 else None
    return _etag_json(request, {
        "months": months,
        "points": pts,
        "daily_avg": round((obs[-1][1] - obs[0][1]) / total_days, 1) if total_days else None,
        "recent_daily": avg_daily_km(obs, _today()),
        "latest_odo": latest_odo_of(obs, v),
    })


def _sentence(rep: dict, prev: Optional[dict], v: Vehicle, has_entries: bool) -> str:
    """用模板拼一句月度总结。"""
    parts = []
    km = rep["mileage"]
    if not km and not has_entries:
        return "这个月还没有记录。"
    if not km and not rep["mileage_known"]:
        parts.append("本月里程未知")
    elif prev and prev["mileage_known"] and prev["mileage"] >= MIN_COMPARISON_KM:
        ch = (km - prev["mileage"]) / prev["mileage"]
        if abs(ch) >= 0.05:
            parts.append(f"比上月同期{'多' if ch > 0 else '少'}跑了 {abs(ch) * 100:.0f}%")
        else:
            parts.append("里程和上月同期差不多")
    else:
        parts.append(f"本月行驶 {km:,.0f} 公里")
    cpk = rep["energy_cost_per_km"]
    if cpk is not None:
        pcpk = prev["energy_cost_per_km"] if prev and prev["mileage"] >= MIN_COMPARISON_KM else None
        if pcpk:
            trend = "降到" if cpk < pcpk - 0.005 else ("升到" if cpk > pcpk + 0.005 else "保持在")
            parts.append(f"每公里补能支出{trend} ¥{cpk:.2f}")
        else:
            parts.append(f"每公里补能支出 ¥{cpk:.2f}")
    if v.energy_type in ("phev", "erev", "bev") and rep.get("home_share") is not None:
        parts.append(f"家充占比 {rep['home_share'] * 100:.0f}%")
    return "，".join(parts) + "。"


def _month_report(v: Vehicle, led, exps, y: int, m: int) -> dict:
    d0, d1, p0, p1 = _elapsed_month(y, m, _today())
    rep = period_report(led, exps, d0, d1, v.initial_odometer_km)
    prev = period_report(led, exps, p0, p1, v.initial_odometer_km)
    has_entries = (any(d0 <= r.ts.date() <= d1 for r in led.records)
                   or any(d0 <= e.ts.date() <= d1 for e in exps)
                   or any(s.start <= d1 and s.end >= d0 for s in led.summaries))
    return {"month": f"{y:04d}-{m:02d}", "report": rep, "prev": prev,
            "sentence": _sentence(rep, prev, v, has_entries)}


def _parse_month(month: Optional[str]) -> tuple:
    if not month:
        t = _today()
        return t.year, t.month
    try:
        y, m = map(int, month.split("-"))
        date(y, m, 1)
        return y, m
    except ValueError as exc:
        raise HTTPException(400, "月份格式应为 YYYY-MM") from exc


@router.get("/calendar")
def calendar(vehicle_id: int, request: Request, month: Optional[str] = None, user: User = Depends(get_current_user),
             db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    y, m = _parse_month(month)
    if (cached := _not_modified(request, db, user, [v.id])) is not None:
        return cached
    d0, d1 = month_bounds(y, m)
    lo = datetime.combine(d0, datetime.min.time())
    hi = datetime.combine(d1 + timedelta(days=1), datetime.min.time())
    recs = list(db.scalars(select(Record).where(Record.vehicle_id == v.id, Record.deleted_at.is_(None),
                                                Record.occurred_at >= lo, Record.occurred_at < hi)
                           .order_by(Record.occurred_at)))
    exps_rows = list(db.scalars(select(Expense).where(Expense.vehicle_id == v.id, Expense.deleted_at.is_(None),
                                                      Expense.occurred_at >= lo, Expense.occurred_at < hi)
                                .order_by(Expense.occurred_at)))
    led = load_ledger(db, v)
    badges = _badges(led)
    days: dict = defaultdict(lambda: {"items": [], "cents": 0, "kinds": []})
    items = [{"type": "record", **record_dict(r), "badges": badges.get(r.id, [])} for r in recs]
    items += [{"type": "expense", **expense_dict(e)} for e in exps_rows]
    _attach_users(db, items)
    for it in items:
        day = it["occurred_at"][:10]
        d = days[day]
        d["items"].append(it)
        if it["type"] == "expense":
            d["cents"] += it["amount_cents"]
        elif it["status"] == "done":
            if it["kind"] in ("fuel", "charge"):
                d["cents"] += it["amount_cents"] or 0
            d["cents"] += it["extra_fee_cents"] or 0
        k = it["kind"] if it["type"] == "record" else "expense"
        if k not in d["kinds"]:
            d["kinds"].append(k)
    for d in days.values():
        d["items"].sort(key=lambda x: x["occurred_at"])
    exps = load_expenses(db, v.id)
    return _etag_json(request, {"month": f"{y:04d}-{m:02d}", "days": days, "report": _month_report(v, led, exps, y, m)})


@router.get("/monthly-report")
def monthly_report(vehicle_id: int, month: Optional[str] = None, user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    y, m = _parse_month(month)
    return _month_report(v, load_ledger(db, v), load_expenses(db, v.id), y, m)


@router.get("/yearly-report")
def yearly_report(vehicle_id: int, year: Optional[int] = None, user: User = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    year = year or _today().year
    led = load_ledger(db, v)
    exps = load_expenses(db, v.id)
    today = _today()
    d0 = date(year, 1, 1)
    d1 = today if year == today.year else date(year, 12, 31)
    rep = period_report(led, exps, d0, d1, v.initial_odometer_km)
    months = []
    for m0, m1 in _months(d0, d1):
        r = period_report(led, exps, m0, m1, v.initial_odometer_km)
        months.append({"month": m0.strftime("%Y-%m"), "mileage": r["mileage"], "total_cents": r["total_cents"],
                       "energy_cents": r["energy_cents"], "energy_cost_missing": r["energy_cost_missing"],
                       "fuel": r["fuel"], "elec": r["elec"]})
    best = max(months, key=lambda x: x["mileage"]) if months else None
    lo = datetime.combine(d0, datetime.min.time())
    hi = datetime.combine(d1 + timedelta(days=1), datetime.min.time())
    # 零元费用和零元补能是真实活动，但不是“最大一笔支出”。
    top_exp = db.scalar(select(Expense).where(Expense.vehicle_id == v.id, Expense.deleted_at.is_(None),
                                              Expense.amount_cents > 0,
                                              Expense.occurred_at >= lo, Expense.occurred_at < hi)
                        .order_by(Expense.amount_cents.desc()).limit(1))
    is_energy = Record.kind.in_(("fuel", "charge"))
    base_paid = case((is_energy, Record.amount_cents), else_=0)
    rec_paid = base_paid + func.coalesce(Record.extra_fee_cents, 0)
    top_row = db.execute(select(Record, rec_paid).where(
        Record.vehicle_id == v.id, Record.deleted_at.is_(None), Record.status == "done",
        Record.occurred_at >= lo, Record.occurred_at < hi,
        (is_energy & Record.amount_cents.is_not(None)) | (~is_energy & (Record.extra_fee_cents > 0)), rec_paid > 0,
    ).order_by(rec_paid.desc(), Record.id.desc()).limit(1)).first()
    top = None
    if top_exp and (not top_row or top_exp.amount_cents >= top_row[1]):
        top = {"type": "expense", **expense_dict(top_exp), "paid_cents": top_exp.amount_cents}
    elif top_row:
        top = {"type": "record", **record_dict(top_row[0]), "paid_cents": top_row[1]}
    years = {year} | {r.ts.year for r in led.records} | {e.ts.year for e in exps}
    for summary in led.summaries:
        years.update(range(summary.start.year, summary.end.year + 1))
    # A zero-amount expense or a snapshot is still activity, not an empty year.
    has_activity = (any(d0 <= row.ts.date() <= d1 for row in led.records)
                    or any(d0 <= row.ts.date() <= d1 for row in exps)
                    or any(s.start <= d1 and s.end >= d0 for s in led.summaries)
                    or bool(rep["mileage"] or rep["total_cents"]))
    return {"year": year, "report": rep, "months": months, "has_activity": has_activity,
            "best_month": best if best and best["mileage"] > 0 else None, "top_item": top,
            "years": sorted(years)}
