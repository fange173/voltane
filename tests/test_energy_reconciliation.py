"""能耗审计回归：记录量、断链、校准时间、归属期间，均使用隔离的合成账本。"""
from datetime import date
from dataclasses import replace

import pytest

from app.engine.aggregate import energy_totals, latest_energy, latest_pair, month_bounds, period_report, rough
from app.engine.ledger import build_ledger
from app.engine.types import Summary, VehicleParams
from app.insights import explain
from tests.test_engine import charge, fuel, snap

ICE = VehicleParams(energy_type="ice", tank_l=50)
BEV = VehicleParams(energy_type="bev", battery_kwh=18)
PHEV = VehicleParams(energy_type="phev", tank_l=50, battery_kwh=18)
JAN = month_bounds(2026, 1)


def test_receipts_win_and_irrelevant_snapshot_does_not_degrade_full_to_full():
    first = fuel(1, "2026-01-01", 0, 20, 15000)
    mid = fuel(2, "2026-01-10", 250, 15, 11250, full=False)
    last = fuel(3, "2026-01-20", 500, 20, 15000)
    for record in (mid, replace(mid, fuel_before_pct=40, fuel_after_pct=60)):
        led = build_ledger(ICE, [first, record, snap(4, "2026-01-12", 300, fuel_pct=45), last])
        [s] = led.fuel_segments
        assert (s.amount, round(s.per100, 2), s.quality) == (35, 7, "A")
        assert rough(led, "fuel", 0)["amount"] == 35


def test_mismatching_charge_receipt_reconciles_with_same_soc_and_period():
    rs = [fuel(1, "2026-01-01", 0, 20, 15000, soc=60)]
    for i, qty in enumerate([12, 12, 18], 2):
        rs.append(charge(i, f"2026-01-0{i}", (i-1)*100, 20, 80, qty, 1200))
    rs.append(fuel(5, "2026-01-10", 400, 20, 15000, soc=60))
    led = build_ledger(PHEV, rs)
    report = period_report(led, [], *JAN)
    assert report["elec_kwh"] == report["combined"]["elec_kwh"] == 42
    assert report["elec"]["overall"]["amount"] == 42
    assert report["elec"]["overall"]["reconciliation"] == 6
    assert rough(led, "elec", 0)["amount"] == 42


@pytest.mark.parametrize("energy", ["fuel", "elec"])
def test_marked_missing_does_not_return_as_rough_or_paired(energy):
    rs = [fuel(1, "2026-01-01", 0, 20, 15000, soc=80),
          charge(2, "2026-01-10", 100, None, None, 10, 500, missed_before=energy=="elec"),
          fuel(3, "2026-01-20", 500, 20, 15000, soc=20, missed_before=energy=="fuel")]
    led = build_ledger(PHEV, rs)
    assert rough(led, energy, 0) is None
    assert latest_energy(led, energy)["per100"] is None
    assert latest_pair(led) is None


def test_short_segments_never_bridge_unknown_interval():
    rs = [snap(1, "2026-01-01", 0, soc=90), charge(2, "2026-01-02", 10, 80, None, None, 500),
          snap(3, "2026-01-03", 100, soc=60), snap(4, "2026-01-04", 200, soc=30)]
    led = build_ledger(BEV, rs)
    assert [(s.start_id,s.end_id) for s in led.elec_segments if s.valid] == [(1,2),(3,4)]
    assert energy_totals(led.elec_segments)["drive"]["distance"] == 110


def test_regressing_odometer_quarantines_interval_without_reordering_or_losing_cash():
    rs = [fuel(i, f"2026-01-0{i}", o, q, 7500) for i,(o,q) in enumerate(
        [(1000,20),(1500,30),(1400,15),(1700,25),(1800,10)],1)]
    led = build_ledger(ICE, rs)
    assert [p.id for p in led.points] == [1,2,3,4,5]
    assert [(s.start_id,s.end_id) for s in led.fuel_segments if s.valid] == [(1,2),(4,5)]
    assert all(s.start_ts <= s.end_ts for s in led.fuel_segments)
    assert rough(led,"fuel",0,4) is None
    assert period_report(led,[],*JAN)["fuel_l"] == 100


@pytest.mark.parametrize("delta", [-1,1])
def test_soc_below_resolution_does_not_flip_between_precise_and_anomaly(delta):
    led = build_ledger(BEV,[snap(1,"2026-01-01",0,soc=22),snap(2,"2026-01-02",100,soc=22+delta)])
    [s] = led.elec_segments
    assert s.status == "uncertain" and s.per100 is None
    assert latest_energy(led,"elec")["per100"] is None


def test_hybrid_net_soc_gain_is_not_diagnosed_as_a_missing_charge():
    led = build_ledger(PHEV,[fuel(1,"2026-01-01",0,20,15000,soc=30),
                             fuel(2,"2026-01-20",200,16,12000,soc=50)])
    assert led.elec_segments[0].status == "net_gain" and not led.hints
    assert latest_pair(led) is None and latest_energy(led,"fuel")["per100"] == 8


def test_no_calibration_or_endpoint_soc_cannot_make_combined_more_certain():
    rs = [fuel(1,"2026-01-01",0,20,15000),charge(2,"2026-01-08",80,None,None,1,100),
          fuel(3,"2026-01-16",200,10,7500)]
    for capacity in [None,18]:
        led = build_ledger(replace(PHEV,battery_kwh=capacity),rs)
        assert not led.combined_segments[0].valid and latest_pair(led) is None
        assert period_report(led,[],*JAN)["elec_kwh"] == 1


def test_unpaired_old_reading_cannot_truncate_long_purchase_estimate():
    led = build_ledger(ICE,[snap(1,"2026-01-01",0),fuel(2,"2026-01-04",50,4,3000),
                            fuel(3,"2026-01-24",350,15,11250,full=False)])
    actual = latest_energy(led,"fuel")
    assert (actual["quality"],actual["distance"],actual["per100"]) == ("C",350,5.43)


def test_future_charge_does_not_revalue_closed_segments_or_their_explanation():
    rs = [charge(1,"2026-01-01",0,10,90,16,1600),snap(2,"2026-01-15",100,soc=40)]
    for extra in ([],[charge(3,"2026-12-01",2000,20,100,19.2,2000)]):
        led = build_ledger(BEV,rs+extra)
        assert led.elec_segments[0].amount == 10
        assert explain(led,led.elec_segments[0])["parts"][0]["k"] == .2
        assert period_report(led,[],date(2026,1,1),date(2026,1,15))["elec"]["drive"]["amount"] >= 10


def test_measured_month_boundary_is_not_smoothed_into_equal_months():
    rs = [charge(9,"2025-12-25",0,10,90,16,1600),fuel(1,"2026-01-01",0,20,15000,soc=90),
          snap(2,"2026-02-01",100,soc=50),fuel(3,"2026-03-01",200,10,7500,soc=40)]
    led=build_ledger(PHEV,rs)
    months=[period_report(led,[],*month_bounds(2026,m)) for m in (1,2)]
    assert [m["combined"]["elec_kwh"] for m in months] == [8,2]
    assert [m["elec"]["drive"]["amount"] for m in months] == [8,2]
    assert sum(m["combined"]["cost_cents"] for m in months)==led.combined_segments[0].cost_cents


def test_summary_reconciles_soc_only_detail_once():
    rs=[snap(1,"2026-01-01",0,soc=80),charge(2,"2026-01-10",100,20,70,None,1000),
        snap(3,"2026-01-20",200,soc=30)]
    s=Summary(1,date(2026,1,10),date(2026,1,10),elec_kwh=10,mode="total")
    led=build_ledger(BEV,rs,[s])
    assert rough(led,"elec",0)["amount"] == 20
    assert period_report(led,[],*JAN)["elec_kwh"] == 10


def test_nested_total_does_not_duplicate_liters_and_cents():
    ss=[Summary(1,*JAN,fuel_l=50,fuel_cents=35000,mode="total"),
        Summary(2,JAN[0],date(2026,12,31),fuel_l=200,fuel_cents=140000,mode="total")]
    rs=[snap(1,"2026-01-01",0),snap(2,"2026-12-31",4000)]
    led=build_ledger(ICE,rs,ss)
    year=period_report(led,[],JAN[0],ss[1].end)
    assert (year["fuel_l"],year["fuel_cents"]) == (200,140000)
    jan=period_report(led,[],*JAN)
    assert (jan["fuel_l"],jan["fuel_cents"]) == (50,35000)


def test_summary_mileage_and_unknown_cost_do_not_create_free_consumption():
    s=Summary(1,*JAN,fuel_l=10,start_odo=1000,end_odo=1100)
    for cents,rate in ((None,None),(0,0),(7500,.75)):
        led=build_ledger(ICE,[],[replace(s,fuel_cents=cents)])
        m=period_report(led,[],*JAN)
        assert m["mileage"]==100 and m["mileage_known"] and m["fuel"]["drive"] is None
        assert m["energy_cost_per_km"]==rate


def test_same_minute_receipts_ledger_range_and_meter_difference_via_api(vehicle, monkeypatch):
    """去标识的账本边界：两张小票可共存，历史油段与建账后的里程不可混算。"""
    from tests.test_api import rec
    from app.routers import stats

    monkeypatch.setattr(stats, "_today", lambda: date(2025, 12, 9))
    vid = vehicle.vid
    assert vehicle.put(f"/api/vehicles/{vid}", json={
        "name": "审计用车", "energy_type": "phev", "tank_capacity_l": 60,
        "battery_usable_kwh": 18.4, "fuel_gauge_mode": "liters",
    }).status_code == 200

    def put(kind, ts, odo, **fields):
        response = rec(vehicle, kind=kind, occurred_at=ts, odometer_km=odo, **fields)
        assert response.status_code == 200, response.text
        return response.json()["record"]["id"]

    put("snapshot", "2025-05-10T16:30", 45, snapshot_tag="delivery", fuel_level_before_pct=16.7)
    put("fuel", "2025-05-10T21:00", 45, fuel_liters=34.56, amount_cents=27000)
    for ts, odo in [("2025-09-01T12:00", 1000), ("2025-10-18T12:00", 1700)]:
        put("charge", ts, odo, charge_kwh=10.05, soc_before_pct=20, soc_after_pct=70, amount_cents=800)
    start = put("snapshot", "2025-10-23T09:18", 1773, snapshot_tag="ledger_start",
                fuel_level_before_pct=10.6 / 60 * 100, soc_before_pct=27)
    meter = put("charge", "2025-12-06T00:25", 2437, charge_kwh=16.55,
                soc_before_pct=22, soc_after_pct=100, amount_cents=1325)
    put("snapshot", "2025-12-06T15:22", 2490, fuel_level_before_pct=6, soc_before_pct=23)
    for grade, liters, cents in [("92", 7.64, 5000), ("95", 23.36, 18152)]:
        put("fuel", "2025-12-06T15:31", 2490, fuel_grade=grade, fuel_liters=liters, amount_cents=cents)
    put("snapshot", "2025-12-06T15:32", 2492, soc_before_pct=22, fuel_level_before_pct=36.8 / 60 * 100)
    put("snapshot", "2025-12-06T15:55", 2503, fuel_level_before_pct=35.6 / 60 * 100)
    end = put("charge", "2025-12-06T16:07", 2503, charge_kwh=5.01, soc_after_pct=48, amount_cents=648)

    overview = vehicle.get("/api/stats/overview", params={"vehicle_id": vid, "range": "month"}).json()
    history = overview["latest"]["combined"]
    assert history["end_id"] == start and history["distance"] == 1728 and history["uncovered_km"] == 730
    recent = overview["latest"]["ledger_fuel_range"]
    assert recent["per100"] is None and (recent["low100"], recent["high100"]) == (0, 1.64)
    assert overview["history"]["fuel"]["per100"] == 1.63
    assert overview["history"]["elec"]["stock_delta"] is None
    report = vehicle.get("/api/stats/monthly-report", params={"vehicle_id": vid, "month": "2025-12"}).json()
    assert (report["report"]["fuel_count"], report["report"]["fuel_l"], report["report"]["energy_cents"]) == (2, 31, 25125)
    assert "每公里补能支出" in report["sentence"] and "每公里能源成本" not in report["sentence"]

    detail = vehicle.get(f"/api/records/{meter}").json()["charge_balance"]
    assert (detail["meter_kwh"], detail["soc_kwh"], detail["difference"]) == (16.55, 15.678, .872)
    explained = vehicle.get(f"/api/records/{start}").json()["segments"]
    parts = next(s for s in explained if s["energy"] == "combined")["explain"]["parts"]
    assert "缺起点可用 SOC" in parts[1]["text"] and parts[1]["metered"] == 20.1
    last = vehicle.get(f"/api/records/{end}").json()["segments"]
    short = next(s for s in last if s["energy"] == "elec")
    assert short["status"] == "uncertain" and short["per100"] is None
    assert "推算" in short["explain"]["parts"][0]["end"]


def test_conflicting_statements_rejected_but_nested_and_other_energy_allowed(vehicle):
    def post(start, end, **fields):
        return vehicle.post("/api/summaries", json={"vehicle_id": vehicle.vid, "mode": "total",
                            "start_date": start, "end_date": end, **fields})

    january = post("2025-01-01", "2025-01-31", fuel_liters=50, fuel_cents=35000)
    assert january.status_code == 200
    assert january.json()["diff"]["inventory"]["fuel_l"] == 50
    assert not any(key.startswith("_") for key in january.json()["diff"])
    assert post("2025-01-15", "2025-02-14", fuel_liters=40).status_code == 400
    assert post("2025-01-01", "2025-01-31", fuel_liters=50).status_code == 400
    assert post("2025-01-01", "2025-01-31", elec_kwh=80).status_code == 200
    assert post("2025-01-01", "2025-12-31", fuel_liters=200, fuel_cents=140000).status_code == 200
    assert post("2024-01-01", "2024-01-31", start_odometer_km=100, end_odometer_km=50).status_code == 400
    assert len(vehicle.get("/api/summaries", params={"vehicle_id": vehicle.vid}).json()) == 3


def test_smaller_invoice_replaces_estimated_quantity_on_its_actual_date():
    summary = Summary(1, *JAN, fuel_l=8, mode="total")
    records = [snap(1, "2026-01-01", 0),
               fuel(2, "2026-01-10", 100, 10, 6000, full=False, estimated_fields=frozenset({"fuel_l"})),
               snap(3, "2026-02-01", 200)]
    ledger = build_ledger(ICE, records, [summary])
    for day, expected in [(5, 0), (10, 8), (11, 0)]:
        d = date(2026, 1, day)
        assert period_report(ledger, [], d, d)["fuel_l"] == expected
    assert rough(ledger, "fuel", 0)["amount"] == 8


def test_missing_is_only_reconciled_by_a_full_explicit_invoice():
    records = [fuel(1, "2026-01-01", 0, 10, 7000),
               fuel(2, "2026-02-01", 350, 20, 14000, missed_before=True)]
    # 1 月 1 日起点小票已含在总账 15 L 中，未定位补能是 5 L。
    invoice = Summary(1, *JAN, fuel_l=15, mode="total")
    for sm, reconciles in [(invoice, True), (replace(invoice, mode="extra"), False),
                           (replace(invoice, start=date(2026, 1, 2)), False),
                           (replace(invoice, fuel_l=10), False),
                           (replace(invoice, fuel_l=None, fuel_cents=10500, fuel_price=7), False)]:
        ledger = build_ledger(ICE, records, [sm])
        assert ledger.fuel_segments[0].status == "missed"
        result = rough(ledger, "fuel", 0)
        if reconciles:
            assert result["amount"] == 25 and result["statement_reconciled"]
            assert latest_energy(ledger, "fuel")["hint"] == "statement_reconciled"
        else:
            assert result is None


def test_capped_parking_shows_the_prediction_and_not_measured_zero():
    from app.engine.types import Mark

    records = [snap(1, "2026-01-01", 0, soc=90), snap(2, "2026-01-02", 100, soc=72.62),
               snap(3, "2026-02-17", 266, soc=46.69)]
    ledger = build_ledger(replace(BEV, battery_kwh=90), records, marks={(3, "elec"): Mark(tag="idle")})
    segment = ledger.elec_segments[-1]
    text = explain(ledger, segment)["parts"][-1]["text"]
    assert segment.idle_capped and "28.85" in text and "封顶取 25.93" in text and "不等于实测零" in text
    idle = energy_totals(ledger.elec_segments)["idle"]
    assert idle["unresolved_count"] == 1 and idle["share"] is None


def test_merged_short_part_preserves_measurement_on_month_boundary_and_cent_total():
    records = [charge(9, "2025-12-28", 0, 10, 90, 16, 1600),
               fuel(1, "2026-01-29", 0, 10, 7213, soc=90),
               snap(2, "2026-02-01", 10, soc=70),
               fuel(3, "2026-03-01", 200, 10, 7213, soc=30)]
    ledger = build_ledger(PHEV, records)
    assert any(s.subsegments for s in ledger.elec_segments)
    reports = [period_report(ledger, [], *month_bounds(2026, month)) for month in (1, 2)]
    assert [r["elec"]["overall"]["amount"] for r in reports] == [4, 8]
    assert [r["combined"]["elec_kwh"] for r in reports] == [4, 8]
    assert sum(r["combined"]["cost_cents"] for r in reports) == ledger.combined_segments[0].cost_cents


def test_combined_gauge_period_books_intermediate_receipt_difference_once():
    recs = [snap(1, "2026-01-01", 0, soc=90, fuel_pct=100),
            fuel(2, "2026-02-01", 100, 25, 17500, full=False, soc=60,
                 fuel_before_pct=20, fuel_after_pct=60),
            snap(3, "2026-03-01", 200, soc=30, fuel_pct=10)]
    led = build_ledger(PHEV, recs)
    both = period_report(led, [], date(2026, 1, 1), date(2026, 3, 1))
    assert both["combined"]["fuel_l"] == both["fuel"]["overall"]["amount"] == 70
    assert both["combined"]["fuel_reconciliation_l"] == 5
    months = [period_report(led, [], *month_bounds(2026, m)) for m in (1, 2)]
    assert [r["combined"]["fuel_l"] for r in months] == [40, 30]

def test_same_charge_limit_reconciles_across_calibration_changes_with_or_without_snapshot():
    rs = [charge(1, "2026-01-01", 0, 15, 80, 13, 1300, charge_full=True),
          charge(2, "2026-02-01", 100, 35, 80, 10.8, 1080, charge_full=True),
          snap(3, "2026-02-15", 200, soc=50),
          charge(4, "2026-03-01", 300, 20, 80, 15, 1500, charge_full=True)]
    for rows in (rs, [r for r in rs if r.id != 3]):
        ledger = build_ledger(BEV, rows)
        assert energy_totals(ledger.elec_segments)["overall"]["amount"] == 25.8
        assert rough(ledger, "elec", 0)["amount"] == 25.8
        assert sum(s.amount for s in ledger.elec_segments) == pytest.approx(25.8, abs=.001)


def test_cash_only_statement_does_not_override_measured_quantity_or_use_future_price():
    old = fuel(1, "2025-12-15", 0, 10, 5000)
    future = fuel(2, "2026-12-10", 2000, 10, 15000)
    bill = Summary(1, *JAN, fuel_cents=6000, mode="total")
    for rows in ([old], [old, future]):
        ledger = build_ledger(ICE, rows, [bill])
        assert period_report(ledger, [], *JAN)["fuel_l"] == 12
    annual = Summary(2, JAN[0], date(2026, 12, 31), fuel_l=9, mode="total")
    ledger = build_ledger(ICE, [old], [bill, annual])
    year = period_report(ledger, [], JAN[0], annual.end)
    assert year["fuel_l"] == 9 and year["fuel_cents"] == 6000
    assert ledger.summary_diffs[bill.id]["fuel_l"] is None


def test_monthly_paid_statements_together_cover_a_quantity_only_period():
    last = date(2026, 2, 28)
    summary = Summary(1, JAN[0], last, fuel_l=20, start_odo=0, end_odo=100)
    paid_first = Summary(2, *JAN, fuel_cents=7500, mode="total")
    paid_second = Summary(3, date(2026, 2, 1), last, fuel_cents=7500, mode="total")
    ledger = build_ledger(ICE, [], [replace(summary, mode="total"), paid_first, paid_second])
    period = period_report(ledger, [], JAN[0], last)
    assert (period["fuel_l"], period["energy_cents"], period["energy_cost_missing"]) == (20, 15000, 0)
    assert period["energy_cost_per_km"] == 1.5


def test_charge_limit_preserved_when_parameters_change_and_old_import_not_rewritten(vehicle):
    from tests.test_api import rec

    config = {"name": "限充测试", "energy_type": "phev", "battery_usable_kwh": 18}
    path = f"/api/vehicles/{vehicle.vid}"
    assert vehicle.put(path, json={**config, "charge_limit_pct": 80}).status_code == 200
    fields = {"kind": "charge", "occurred_at": "2025-12-01T12:00", "odometer_km": 100,
              "charge_to_limit": True, "charge_kwh": 8, "amount_cents": 800}
    saved = rec(vehicle, **fields).json()["record"]
    assert saved["soc_after_pct"] == 80 and "soc_after" in saved["estimated_fields"]
    assert vehicle.put(path, json={**config, "charge_limit_pct": 100}).status_code == 200
    edited = vehicle.put(f"/api/records/{saved['id']}", json={**fields, "vehicle_id": vehicle.vid,
                         "note": "只改备注", "version": saved["version"]})
    assert edited.status_code == 200
    assert vehicle.get(f"/api/records/{saved['id']}").json()["soc_after_pct"] == 80
    imported = rec(vehicle, **{**fields, "occurred_at": "2025-12-03T12:00", "source": "import",
                               "odometer_km": 200}).json()["record"]
    assert imported["soc_after_pct"] is None


def test_observed_full_cycles_conserve_receipts_and_monthly_totals_with_changing_k():
    from random import Random

    for seed in range(20):
        rng = Random(seed)
        rows = [charge(1, "2025-01-01", 0, 20, 80, 12, 1000, charge_full=True)]
        odo = 0
        bought = 0
        for month in range(1, 13):
            odo += rng.randint(5, 65)
            rows.append(snap(month * 2, f"2025-{month:02d}-15", odo, soc=rng.randint(57, 66)))
            odo += rng.randint(55, 125)
            before = rng.randint(17, 32)
            qty = round((80 - before) * rng.uniform(.185, .219), 2)
            bought += qty
            rows.append(charge(month * 2 + 1, f"2025-{month:02d}-26", odo, before, 80,
                               qty, round(qty * 85), charge_full=True))
        ledger = build_ledger(BEV, rows)
        assert all(s.valid for s in ledger.elec_segments)
        full = energy_totals(ledger.elec_segments)["overall"]
        assert full["amount"] == pytest.approx(bought, abs=.015)
        assert rough(ledger, "elec", 0)["amount"] == pytest.approx(bought, abs=.005)
        periods = [period_report(ledger, [], *month_bounds(2025, m)) for m in range(1, 13)]
        assert sum(r["elec"]["overall"]["amount"] for r in periods) == pytest.approx(bought, abs=.06)


def test_fleet_prices_keep_their_vehicle_when_aggregating_multiple_ledgers(vehicle):
    from tests.test_api import rec

    response = vehicle.post("/api/vehicles", json={"name": "第二本账", "energy_type": "ice"})
    assert response.status_code == 200
    other_id = response.json()["id"]
    for vid, cents in [(vehicle.vid, 7000), (other_id, 8000)]:
        assert rec(vehicle, vehicle_id=vid, fuel_liters=10, amount_cents=cents).status_code == 200
    fleet = vehicle.get("/api/stats/cost", params={"date_from": "2026-09-01", "date_to": "2026-09-30"})
    assert fleet.status_code == 200
    prices = fleet.json()["prices"]["fuel"]
    assert sorted((p["price"], p["vehicle_id"]) for p in prices) == [(7.0, vehicle.vid), (8.0, other_id)]
