"""Opt-in E2E test for mobile Voltane. No deployed URL or existing profile/DB is accepted.

Requires requirements-dev.txt + playwright. Example:
  python -m playwright install chromium webkit
  python scripts/check-mobile-pwa.py --engine chromium
  python scripts/check-mobile-pwa.py --engine webkit
Use --chromium-executable to test an installed Chromium-family browser with a NEW profile.
Optional --baseline-static points to a clean app/static checkout of the comparison build.
Optional --artifacts saves only synthetic viewport images and test measurements there.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import date, datetime
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import threading
from time import monotonic, sleep
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


@contextmanager
def isolated_server(directory):
    from unittest.mock import patch
    db_path = directory / "qa.sqlite"
    assert not db_path.exists()
    os.environ.update(DATABASE_URL="sqlite:///" + str(db_path), BACKUP_DIR=str(directory / "backups"),
                      SECRET_KEY=secrets.token_urlsafe(48), DISABLE_JOBS="1", COOKIE_SECURE="false")
    import uvicorn
    from sqlalchemy import select
    from app.database import SessionLocal, User, Vehicle, VehicleMember, hash_password, init_db
    from app.main import app
    from scripts.seed_demo import seed_phev, seed_bev, seed_sparse

    roles = ("owner", "editor", "viewer", "empty")
    accounts = {role: ("ux_" + role, secrets.token_urlsafe(24)) for role in roles}
    with patch("app.database.DEFAULT_ADMIN", ("admin", secrets.token_urlsafe(32))):
        init_db()
        with SessionLocal() as db:
            people = {r: User(username=n, password_hash=hash_password(p), role="member", display_name="演示" + r)
                      for r, (n,p) in accounts.items()}
            db.add_all(people.values()); db.flush()
            for seed in (seed_phev, seed_bev, seed_sparse):
                seed(db, people["owner"], date.today())
            db.flush()
            cars = list(db.scalars(select(Vehicle).order_by(Vehicle.id)))
            ids = [v.id for v in cars]
            for r in ("viewer", "editor"):
                db.add(VehicleMember(vehicle_id=ids[0], user_id=people[r].id, role=r))
            db.commit()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", 0)); sock.listen(128)
            url = "http://127.0.0.1:" + str(sock.getsockname()[1])
            server = uvicorn.Server(uvicorn.Config(app, log_level="error", access_log=False))
            thread = threading.Thread(target=server.run, kwargs={"sockets":[sock]}, daemon=True)
            thread.start()
            deadline = monotonic() + 10
            while not server.started and thread.is_alive() and monotonic() < deadline:
                sleep(.02)
            if not server.started:
                raise RuntimeError("isolated test server failed to start")
            try:
                yield url, accounts, ids
            finally:
                server.should_exit = True
                thread.join(timeout=10)


def compare_assets(context, directory):
    """Replace the document and immutable asset GETs only. Both versions read the same real API."""
    directory = Path(directory)
    template = (directory / "index.html").read_text()
    assert "__ASSET_BASE__" in template
    prefix = "/static/v/baseline-fixture"
    css = "\n".join(p.read_text() for p in sorted((directory / "css").glob("*.css")))
    scripts = {prefix + "/js/" + p.name: p.read_text() for p in (directory / "js").glob("*.js")}

    def fixture(route):
        from urllib.parse import urlsplit
        path = urlsplit(route.request.url).path
        if route.request.resource_type == "document":
            return route.fulfill(content_type="text/html; charset=utf-8", body=template.replace("__ASSET_BASE__",prefix))
        if path == prefix + "/style.css":
            return route.fulfill(content_type="text/css; charset=utf-8", body=css)
        if path in scripts:
            return route.fulfill(content_type="text/javascript; charset=utf-8", body=scripts[path])
        if path == prefix + "/icon.svg":
            return route.fulfill(content_type="image/svg+xml", body=(directory / "icon.svg").read_bytes())
        return route.continue_()
    context.route("**/*", fixture)


class Audit:
    def __init__(self, browser, engine, server, artifacts):
        self.browser, self.engine, self.server, self.artifacts = browser, engine, server, artifacts
        self.url, self.accounts, self.cars = server
        self.steps, self.metrics, self.pages, self.errors = [], {}, [], []
        self.owner = None
        self.active_step = ""

    def context(self, role="owner", width=390, height=844, sw=True, dark=False):
        c = self.browser.new_context(base_url=self.url, viewport={"width":width, "height":height},
                                     device_scale_factor=1, is_mobile=True, has_touch=True,
                                     color_scheme="dark" if dark else "light", locale="zh-CN",
                                     reduced_motion="reduce", service_workers="allow" if sw else "block")
        c.set_default_timeout(5500)
        name,pwd = self.accounts[role]
        login = c.request.post("/api/auth/login", data={"username": name, "password": pwd})
        assert login.ok, login.status
        p=c.new_page()
        p.on("pageerror",lambda error:self.errors.append(str(error)[:240]))
        self.pages.append(c)
        return c,p

    def shot(self,p,name):
        if self.artifacts:
            p.screenshot(path=str(self.artifacts / (self.engine + "-" + name + ".png")), animations="disabled")

    def step(self, title, fn):
        self.active_step = title
        fn()
        self.steps.append(title)
        print(self.engine + " PASS " + title, flush=True)

    @staticmethod
    def ready(p,sel):
        expect(p.locator(sel).first).to_be_visible()

    def go(self,p,path,sel):
        p.goto(self.url + path)
        self.ready(p,sel)

    @staticmethod
    def active(p):
        return p.locator(".sheet-root:not([inert]) .sheet:not(.closing)").last

    def measure(self, label, baseline=None):
        c,p=self.context(sw=False)
        if baseline: compare_assets(c,baseline)
        self.go(p,"/",".hero .big-val")
        self.ready(p,"#history-card")
        p.evaluate("() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))")
        self.metrics[label] = p.evaluate("""() => {
          const hero=document.querySelector('.hero'), node=s=>document.querySelector(s),
            box=e=>Math.round(e.getBoundingClientRect().height);
          return { width:innerWidth, height:innerHeight, heroHeight:box(hero),
            heroHan:(hero.innerText.match(/[\u3400-\u9fff]/g)||[]).length,
            historyHeight:box(node('#history-card')),
            firstPaidY:Math.round(node('#home-cost-card').getBoundingClientRect().top),
            recentY:Math.round(node('#recent').getBoundingClientRect().top),
            nav:box(node('#bottom-nav')), mainPlus:box(node('#fab')),
            overflow:document.documentElement.scrollWidth>document.documentElement.clientWidth };
        }""")
        assert not self.metrics[label]["overflow"]
        self.shot(p, "home-"+label)
        p.set_viewport_size({"width":360,"height":740})
        self.go(p,"/new/charge",".rec-form [name=charge_kwh]")
        p.wait_for_function("""() => {const sh=document.querySelector('.sheet'); return sh && !sh.getAnimations().some(a=>a.playState==='running'||a.pending) && getComputedStyle(sh).transform==='none';}""")
        p.evaluate("() => document.fonts.ready.then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))")
        self.metrics[label]["chargeAmountY"]=round(p.locator(".rec-form [name=amount]").bounding_box()["y"])
        self.metrics[label]["chargeFieldY"]=round(p.locator(".rec-form [name=charge_kwh]").bounding_box()["y"])
        self.shot(p,"charge-"+label)
        c.close()

    def ledger(self):
        c,p=self.context(sw=False); self.owner=c
        self.go(p,"/",".hero")
        expect(p.locator(".hero .audit-fold")).not_to_have_attribute("open","")
        assert "未计入" in p.locator(".hero").inner_text()
        assert "折合油耗 =" not in p.locator(".hero").inner_text()
        p.locator(".hero summary").click()
        expect(p.locator(".hero")).to_contain_text("折合油耗 =")
        p.locator(".hero summary").click()
        assert p.locator("#recent").bounding_box()["y"]<p.locator("#history-card").bounding_box()["y"]
        assert self.metrics["after"]["firstPaidY"]<844
        if "before" in self.metrics:
            assert self.metrics["after"]["heroHeight"]<self.metrics["before"]["heroHeight"]
            assert self.metrics["after"]["chargeAmountY"]<self.metrics["before"]["chargeAmountY"]
        self.go(p,"/records",".rec-row")
        for width in (320,360,390):
            p.set_viewport_size({"width":width,"height":740})
            geo=p.evaluate("""() => {const get=q=>document.querySelector(q), row=get('.rec-row'),
              title=row.querySelector('.t'), price=row.querySelector('.rec-right b'),
              t=title.getBoundingClientRect(), r=price.getBoundingClientRect();
              return {doc:document.documentElement.scrollWidth,tab:innerWidth,
                nowrap:getComputedStyle(title).whiteSpace,clip:title.scrollWidth>title.clientWidth+1,
                amountOverlap:t.right>r.left+1, select:get('#rec-extra').getBoundingClientRect().right,
                clear:get('#rec-clear').hidden,glass:getComputedStyle(get('#bottom-nav')).backdropFilter ||
                  getComputedStyle(get('#bottom-nav')).webkitBackdropFilter};}""")
            assert geo["doc"]==width and geo["select"]<=width+1 and not geo["amountOverlap"] and not geo["clip"],geo
            assert geo["clear"]
            self.metrics["records"+str(width)]=geo
            if width==320:self.shot(p,"records-320")
        # 在防抖结束前切换筛选，也要保留输入的搜索词。
        p.locator("#rec-q").fill("家里车位")
        with p.expect_request(lambda req: "/api/records?" in req.url and "kind=estimated_odometer" in req.url) as search:
            p.locator("#rec-extra").select_option("estimated_odometer")
        assert parse_qs(urlsplit(search.value.url).query)["q"] == ["家里车位"]
        expect(p.locator("#rec-q")).to_have_value("家里车位")
        p.locator("#rec-clear").click()
        p.locator("#rec-extra").select_option("anomaly")
        expect(p.locator("#rec-clear")).to_be_visible()
        assert p.locator("#rec-extra").input_value()=="anomaly"
        p.locator("#rec-clear").click()
        expect(p.locator("#rec-filters [data-v='']")).to_have_attribute("aria-pressed","true")
        p.locator("#rec-filters [data-v=fuel]").click()
        p.locator("#vpill").click()
        self.active(p).locator('[data-id="'+str(self.cars[1])+'"]').click()
        expect(p.locator("#vpill")).to_contain_text("Model Y")
        expect(p.locator("#rec-filters [data-v='']")).to_have_attribute("aria-pressed","true")
        assert not p.locator("#rec-filters [data-v=fuel]").count()
        p.locator("#vpill").click()
        self.active(p).locator('[data-id="'+str(self.cars[0])+'"]').click()
        expect(p.locator("#vpill")).to_contain_text("秦PLUS")
        p.locator("#bottom-nav [data-nav=home]").click()
        self.ready(p,".hero")
        self.ready(p,"#fab")
        p.locator("#fab").click()
        expect(self.active(p)).to_contain_text("记一笔")
        assert p.locator("#app").evaluate("e=>e.inert")
        self.active(p).locator("[data-k=charge]").click()
        expect(self.active(p).locator("[name=charge_kwh]")).to_be_visible()
        self.active(p).locator("[name=charge_kwh]").fill("18.50")
        p.keyboard.press("Tab")
        assert p.evaluate("() => !!document.activeElement.closest('.sheet-root:not([inert])')")
        p.go_back()
        expect(p.locator(".sheet-root:not([inert])")).to_have_count(0)
        assert p.url.rstrip("/")==self.url
        assert not p.locator("#app").evaluate("e=>e.inert")
        # A real closed-sheet postcondition, not only the start of its exit animation.
        expect(p.locator(".sheet-root")).to_have_count(0)
        self.go(p,"/new/charge",".rec-form")
        expect(self.active(p).locator("[name=charge_kwh]")).to_have_value("18.50")
        expect(self.active(p).locator("[data-stage] button").first).to_have_attribute("aria-pressed","true")
        self.active(p).locator(".sheet-x").click()
        expect(p.locator(".sheet-root")).to_have_count(0)
        c.close()

    def recording(self):
        c,p=self.context(width=360,height=740,sw=False)
        self.go(p,"/new/fuel",".rec-form")
        sh=self.active(p)
        sh.locator("[data-save]").click()
        expect(sh.locator("[name=odometer_km]")).to_be_focused()
        expect(sh.locator("[data-field-error]")).to_contain_text("里程")
        sh.locator("[name=odometer_km]").fill("25301")
        sh.locator("[name=fuel_liters]").fill("25")
        sh.locator("[name=fuel_unit_price]").fill("7.50")
        expect(sh.locator("[name=amount]")).to_have_value("187.5")
        assert sh.locator("[name=amount]").evaluate("e=>!!e.labels.length")
        sh.locator("details.more > summary").click()
        sh.locator("[data-amount-mode]").click()
        expect(sh.locator("[name=amount]")).to_have_attribute("inputmode","text")
        sh.locator("[name=amount]").fill("150+37.5")
        sh.locator("[name=note]").fill("qa-fuel")
        with p.expect_response(lambda r: r.url.endswith("/api/records") and r.request.method=="POST") as fuel:
            sh.locator("[data-save]").click()
        assert fuel.value.ok, fuel.value.status
        fr=fuel.value.json()["record"]; assert fr["amount_cents"]==18750 and fr["fuel_liters"]==25
        expect(p.locator(".sheet-root:not([inert])")).to_have_count(0)
        self.go(p,"/new/charge",".rec-form")
        sh=self.active(p)
        expect(sh.locator("[name=amount]")).to_be_in_viewport()
        sh.get_by_role("button",name="刚插枪 · 记开始").click()
        expect(sh.locator("[name=amount]")).to_be_hidden()
        expect(sh.locator("[name=soc_after_pct]")).to_be_hidden()
        expect(sh.locator("[name=soc_before_pct]")).to_be_visible()
        sh.locator("[name=odometer_km]").fill("25315")
        sh.locator("[name=soc_before_pct]").fill("28")
        with p.expect_response(lambda r:r.url.endswith("/api/records") and r.request.method=="POST") as started:
            sh.get_by_role("button",name="记下开始充电").click()
        assert started.value.ok,started.value.status
        rec=started.value.json()["record"]
        assert rec["status"]=="in_progress" and rec["charge_kwh"] is None and rec["amount_cents"] is None
        self.ready(p,"[data-finish]")
        p.locator("[data-finish]").first.click()
        sh=self.active(p)
        expect(sh.locator("h2")).to_have_text("结束充电")
        sh.locator("[name=charge_kwh]").fill("18.2")
        sh.locator("[name=amount]").fill("21.84")
        sh.locator("[name=soc_after_pct]").fill("94")
        with p.expect_response(lambda r:r.url.endswith("/api/records/"+str(rec["id"])) and r.request.method=="PUT") as finished:
            sh.locator("[data-save]").click()
        assert finished.value.ok,finished.value.status
        fin=finished.value.json()["record"]
        assert fin["id"]==rec["id"] and fin["amount_cents"]==2184 and fin["status"]=="done"
        expect(p.locator(".sheet-root:not([inert])")).to_have_count(0)
        self.go(p,"/new/snapshot",".rec-form")
        sh=self.active(p)
        sh.locator('[data-snap] [data-v="other"]').click()
        expect(sh.locator("[data-park-help]")).to_be_hidden()
        sh.locator('[data-snap] [data-v="before_park"]').click()
        expect(sh.locator("[data-park-help]")).to_be_visible()
        self.go(p,"/new/expense",".rec-form")
        sh=self.active(p)
        expect(sh.locator("[name=amount]")).to_be_in_viewport()
        sh.locator("[data-extra-cat]").select_option("insurance")
        expect(sh.locator("[name=period_end]")).to_be_visible()
        assert not sh.locator("[data-split-insurance]").evaluate("e => e.open")
        sh.locator("[data-split-insurance] summary").click()
        sh.locator("[data-ins]").first.fill("145.50")
        expect(sh.locator("[name=amount]")).to_have_value("145.50")
        sh.locator('[data-cat="parking"]').click()
        expect(sh.locator("[name=period_end]")).to_be_hidden()
        sh.locator("[name=amount]").fill("12.5")
        self.shot(p,"expense")
        with p.expect_response(lambda r:r.url.endswith("/api/expenses") and r.request.method=="POST") as expense:
            sh.locator("[data-save]").click()
        assert expense.value.ok
        row=expense.value.json()["expense"]
        assert row["category"]=="parking" and row["amount_cents"]==1250 and row["period_end"] is None
        self.fuel_id=fr["id"]
        c.close()

    def conflict(self):
        c,p=self.context(sw=False); other,_=self.context("editor",sw=False)
        self.go(p,"/records/"+str(self.fuel_id),".sheet [data-edit]")
        self.active(p).locator("[data-edit]").click()
        self.ready(p,".rec-form")
        sh=self.active(p)
        sh.locator("[name=note]").fill("我的未保存备注")
        rid=self.fuel_id
        old=other.request.get("/api/records/"+str(rid)).json()
        update={k:old[k] for k in ("vehicle_id","kind","occurred_at","odometer_km","fuel_liters","fuel_grade","fuel_is_full","version")}
        update.update(note="另一位记录者的备注",amount_cents=19000)
        assert other.request.put("/api/records/"+str(rid),data=update).ok
        sh.locator("[data-save]").click()
        self.ready(p,".conflict-panel")
        expect(sh.locator("[name=note]")).to_have_value("我的未保存备注")
        expect(sh.locator(".conflict-panel")).to_contain_text("另一位记录者的备注")
        p.locator("[data-view-current]").click()
        expect(self.active(p).locator("h2")).to_contain_text("只读")
        p.go_back()
        expect(p.locator(".sheet-root:not([inert]) .conflict-panel")).to_be_visible()
        expect(self.active(p).locator("[name=note]")).to_have_value("我的未保存备注")
        assert c.request.get("/api/records/"+str(rid)).json()["note"]=="另一位记录者的备注"
        p.go_back()
        expect(p.locator(".sheet-root:not([inert])")).to_have_count(0)
        other.close(); c.close()

    def wizard(self):
        c,p=self.context("empty",sw=False)
        self.go(p,"/",".welcome")
        p.get_by_role("link", name="添加我的车").click()
        self.ready(p,"#wiz")
        p.locator("#wiz [name=name]").fill("验收新车")
        p.locator("#wiz-next").click()
        self.ready(p,"#wiz [name=tank_capacity_l]")
        p.locator("[name=tank_capacity_l]").fill("45")
        p.reload()
        self.ready(p,"[data-resume]")
        p.get_by_role("button",name="继续填写").click()
        expect(p.locator("[name=tank_capacity_l]")).to_have_value("45")
        p.locator("#wiz-skip").click()
        p.locator("#wiz-skip").click()
        self.ready(p,"#wiz .rem-pick")
        with p.expect_response(lambda r:r.url.endswith("/api/vehicles") and r.request.method=="POST") as created:
            p.locator("#wiz-next").click()
        assert created.value.ok,created.value.status
        body=created.value.request.post_data_json
        assert body["name"]=="验收新车" and body["start"] is None and body["tank_capacity_l"] is None
        self.go(p,"/vehicles/new","#wiz")
        assert not p.locator("[data-resume]").count()
        c.close()

    def batches(self):
        c,p=self.context(sw=False)
        self.go(p,"/me/data","#imp-drop")
        # File input is visually represented by its associated label.
        sample={"app":"voltane","version":2,"expenses":[{"category":"parking","title":"批次验收",
                "amount_cents":300,"occurred_at":"2026-07-04T12:00"}]}
        p.locator("#imp-file").set_input_files({"name":"fixture.json","mimeType":"application/json",
                                               "buffer":json.dumps(sample).encode()})
        with p.expect_response(lambda r:"/api/import?" in r.url and r.request.method=="POST") as imported:
            p.locator("#imp-go").click()
        assert imported.value.ok, imported.value.status
        bid=imported.value.json()["batch"]
        expect(p.locator("[data-import-receipts]")).to_contain_text(bid[-6:])
        self.go(p,"/me","#theme-seg")
        self.go(p,"/me/data","[data-import-receipts] summary")
        p.locator("[data-import-receipts] summary").filter(has_text=bid[-6:]).click()
        p.locator('[data-undo="'+bid+'"]').click()
        expect(self.active(p)).to_contain_text(bid[-6:])
        self.active(p).locator("[data-x]").click()
        expect(p.locator(".sheet-root:not([inert])")).to_have_count(0)
        assert c.request.get("/api/import/batches",params={"vehicle_id":self.cars[0]}).json()["items"]
        p.locator('[data-undo="'+bid+'"]').click()
        with p.expect_response(lambda r:"/api/import/"+bid in r.url and r.request.method=="DELETE") as undone:
            self.active(p).locator("[data-ok]").click()
        assert undone.value.ok and undone.value.json()["expenses"]==1
        expect(p.locator("[data-import-receipts]")).not_to_contain_text(bid[-6:])
        c.close()

    def offline(self):
        c,p=self.context(width=360,height=740)
        self.go(p,"/",".hero")
        p.wait_for_function("() => !!navigator.serviceWorker.controller",timeout=15000)
        self.go(p,"/me","#pwa-info")
        p.locator("#pwa-info summary").click()
        expect(p.locator("[data-pwa-ready]")).to_contain_text("已准备好")
        c.set_offline(True)
        self.go(p,"/new/expense",".local-page")
        sh=self.active(p)
        expect(sh.locator("[data-save]")).to_contain_text("保存到本机")
        assert not p.locator("#recent").count()
        sh.locator('[data-cat="parking"]').click()
        sh.locator("[name=amount]").fill("7.49")
        sh.locator("[data-exp-more] summary").click()
        sh.locator("[name=note]").fill("仅本机-端到端")
        sh.locator("[data-save]").click()
        expect(p.locator("[data-local-list]")).to_contain_text("7.49")
        expect(p.locator("[data-local-list]")).to_contain_text("待同步")
        p.goto(self.url+"/")
        expect(p.locator("[data-local-list]")).to_contain_text("仅本机-端到端")
        c.set_offline(False)
        self.ready(p,".hero")
        self.go(p,"/records",".rec-row")
        p.locator("#rec-q").fill("仅本机-端到端")
        expect(p.locator("#rec-list .rec-row")).to_have_count(1)
        expect(p.locator("#rec-local")).to_be_hidden()
        results=c.request.get("/api/records",params={"vehicle_id":self.cars[0],"q":"仅本机-端到端"}).json()["items"]
        assert len(results)==1 and results[0]["amount_cents"]==749
        c.close()

    def insights(self):
        c,p=self.context(sw=False)
        self.go(p,"/stats/energy",".stats-jumps")
        p.locator("[data-jump=charge-calibration]").click()
        expect(p.locator("#charge-calibration")).to_be_focused()
        p.locator("[data-jump=seg-list]").click()
        expect(p.locator("#seg-list")).to_be_focused()
        p.locator("[data-jump]").first.click()
        chart=p.locator("svg[role=slider]").first
        chart.focus();chart.press("Home");chart.press("ArrowRight")
        assert chart.get_attribute("aria-valuenow") in ("1","2") and chart.get_attribute("aria-valuetext")
        # 范围已切换但新请求尚未返回时，不显示上个范围的数值。
        assert p.locator("#e-range").evaluate("""el => {
          el.querySelector("button:not(.on)").click();
          return !document.querySelector("#stats-body .kpi-value");
        }""")
        self.ready(p,".stats-jumps")
        self.go(p,"/stats/calendar",".month-report")
        sel=p.locator("button.cal-cell[aria-pressed=true]")
        expect(sel).to_have_count(1)
        first=p.locator("button.cal-cell").first
        first.click()
        expect(first).to_have_attribute("aria-pressed","true")
        rep=c.request.get("/api/stats/calendar",params={"vehicle_id":self.cars[0]}).json()["report"]["report"]
        disclosure=p.locator(".month-report details")
        assert disclosure.count()==int(bool(rep["summary_cents"]))
        if disclosure.count():
            assert not disclosure.evaluate("e => e.open")
            disclosure.locator("summary").click()
            expect(disclosure).to_contain_text("不是实际消耗成本")
        else: assert "账单补差" not in p.locator(".month-report").inner_text()
        self.go(p,"/stats/year/2000",".year-head")
        expect(p.get_by_role("status").filter(has_text="2000 年还没有记录")).to_be_visible()
        expect(p.locator("#y-km")).to_have_count(0)
        self.go(p,"/reminders","#rem-list .rem-summary")
        self.go(p,"/vehicle","#vpage")
        p.locator("#s-add").click()
        sh=self.active(p)
        expect(sh.locator("[data-mode-note]")).to_be_hidden()
        sh.locator("#s-mode [data-v=total]").click()
        expect(sh.locator("[data-mode-note]")).to_be_visible()
        self.go(p,"/me/places","#pl-add")
        assert "记录时可以一键选择" not in p.locator("#view").inner_text()
        self.go(p,"/me/join","#code")
        assert not p.locator("#join").is_enabled()
        assert "一起记录和查看" not in p.locator("#view").inner_text()
        c.close()

    def role_media(self):
        c,p=self.context("viewer",sw=False)
        self.go(p,"/",".hero")
        expect(p.locator("#fab")).to_be_hidden()
        assert p.locator("#bottom-nav").evaluate("e=>getComputedStyle(e).gridTemplateColumns.split(' ').length")==4
        # 横拖底栏时第二根手指落下，应取消拖动，不能切换页面。
        p.locator("#bottom-nav").evaluate("""nav => {
          const start = nav.querySelector('[data-nav=home]');
          const send = (type, xs) => {
            const event = new Event(type, {bubbles:true, cancelable:true});
            event.touches = xs.map(clientX => ({clientX, clientY:600}));
            event.changedTouches = [{clientX:nav.getBoundingClientRect().right - 22, clientY:600}];
            start.dispatchEvent(event);
          };
          send("touchstart", [45]);
          send("touchmove", [200]);
          send("touchstart", [200, 300]);
          send("touchend", [200]);
          send("touchend", []);
        }""")
        expect(p.locator("#bottom-nav a[aria-current=page]")).to_have_attribute("data-nav","home")
        for route in ("records","stats","me"):
            p.locator("#bottom-nav a[data-nav="+route+"]").tap()
            expect(p.locator("#bottom-nav a[aria-current=page]")).to_have_attribute("data-nav",route)
        self.go(p,"/new/charge",".hero")
        assert not p.locator(".rec-form").count()
        expect(p.locator(".toast-root")).to_contain_text("查看权限")
        self.go(p,"/me/data","#trash")
        assert not p.locator("#imp-go").count() and not p.locator("[data-import-receipts]").count()
        c.close()
        for dark in (False,True):
            c,p=self.context(sw=False,dark=dark)
            self.go(p,"/records",".rec-row")
            self.ready(p,"#bottom-nav")
            # Both desktop runners support targeted scrolling. Mobile WebKit does not
            # expose mouse wheels: this verifies layout/occlusion, not gesture physics.
            p.locator("#rec-list .rec-row").nth(10).scroll_into_view_if_needed()
            p.wait_for_function("() => window.scrollY>100")
            p.evaluate("document.fonts.ready.then(()=>true)")
            self.shot(p,"dock-"+("dark" if dark else "light"))
            self.metrics["dock-"+("dark" if dark else "light")] = p.locator("#bottom-nav").evaluate("""e=>{
              const s=getComputedStyle(e), b=e.getBoundingClientRect();
              return {background:s.backgroundColor, blur:s.backdropFilter||s.webkitBackdropFilter,
                height:b.height, safeBottom:innerHeight-b.bottom,
                plus:e.querySelector('#fab').getBoundingClientRect().width};}""")
            nav=p.locator("#bottom-nav")
            assert round(nav.bounding_box()["height"])==62
            last=p.locator("#rec-list .rec-row").last
            if p.locator(".end-mark").count():
                p.locator(".end-mark").last.scroll_into_view_if_needed()
            else:
                p.locator("#rec-list").locator("button").last.scroll_into_view_if_needed()
            # At the real scroll boundary the last item must not stay behind the dock.
            p.evaluate("() => window.scrollTo(0,document.documentElement.scrollHeight)")
            p.wait_for_function("() => scrollY+innerHeight>=document.documentElement.scrollHeight-2")
            assert last.bounding_box()["y"]+last.bounding_box()["height"]<=nav.bounding_box()["y"]+1
            p.set_viewport_size({"width":320,"height":740})
            p.locator("#rec-list .rec-row").first.tap()
            hero=p.locator(".detail-hero")
            expect(hero).to_be_visible()
            assert hero.evaluate("""e=>{
              const title=e.querySelector('.detail-title'), amount=e.querySelector('.detail-amount');
              title.textContent='保养 · ServiceRecord202612130001';
              amount.textContent='¥12,345.67';
              return title.scrollWidth<=title.clientWidth+1 && e.scrollWidth<=e.clientWidth+1 &&
                title.getBoundingClientRect().right<=amount.getBoundingClientRect().left;
            }""")
            c.close()

    def retry(self):
        c,p=self.context(sw=False)
        gate={"fail":True}
        def route(r):
            if gate["fail"]: r.fulfill(status=503,content_type="application/json",body='{"detail":"测试暂不可用"}')
            else:r.continue_()
        p.route("**/api/stats/overview?*",route)
        self.go(p,"/","[data-overview-retry]")
        gate["fail"]=False;p.locator("[data-overview-retry]").click()
        self.ready(p,".hero")
        gate["fail"]=True;p.reload()
        self.ready(p,"[data-overview-retry]")
        expect(p.locator("[data-overview-retry]")).to_contain_text("上次")
        assert p.locator(".hero").is_visible()
        gate["fail"]=False;p.locator("[data-overview-retry]").click()
        expect(p.locator("[data-overview-retry]")).to_have_count(0)
        c.close()


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--engine", action="append",choices=["chromium","webkit"])
    ap.add_argument("--chromium-executable",type=Path)
    ap.add_argument("--baseline-static",type=Path)
    ap.add_argument("--artifacts",type=Path)
    opts=ap.parse_args()
    if opts.artifacts: opts.artifacts.mkdir(parents=True,exist_ok=True)
    results={}
    failed=False
    for eng in opts.engine or ["chromium"]:
        with tempfile.TemporaryDirectory(prefix="voltane-mobile-") as td:
            # engine/database singletons are process-scoped. Each invocation has one test database.
            if len(opts.engine or [])>1:
                raise SystemExit("Run each engine in its own process so it gets a fresh test DB.")
            with isolated_server(Path(td)) as server, sync_playwright() as pw:
                args={"headless":True}
                if eng=="chromium" and opts.chromium_executable: args["executable_path"]=str(opts.chromium_executable)
                browser=getattr(pw,eng).launch(**args)
                a=Audit(browser,eng,server,opts.artifacts)
                try:
                    if opts.baseline_static: a.step("同账本基线", lambda:a.measure("before",opts.baseline_static))
                    a.step("新版首页与充电首屏",lambda:a.measure("after"))
                    for title,fn in [("列表与筛选、返回、焦点、草稿",a.ledger),("真实录入、三填二、两步充电、费用与快照",a.recording),
                          ("两账号冲突与嵌套核对",a.conflict),("建车草稿刷新与跳过",a.wizard),
                          ("导入回执跨页与撤销",a.batches),("离线冷启、恢复联网与一次入账",a.offline),
                          ("统计、日历、年报、体检与邀请",a.insights),("只读和深浅色底栏、页尾避让",a.role_media),
                          ("弱网失败与重试",a.retry)]:
                        a.step(title,fn)
                    assert not a.errors, a.errors
                except Exception as exc:
                    failed=True
                    print(eng, "FAILED", a.active_step, type(exc).__name__, str(exc)[:1700], flush=True)
                    if opts.artifacts:
                        for pc in reversed(a.pages):
                            try:
                                if pc.pages: a.shot(pc.pages[-1],"failed");break
                            except Exception: pass
                    import traceback
                    traceback.print_exc(limit=4)
                finally:
                    results[eng]={"steps":a.steps,"metrics":a.metrics,"errors":a.errors,"passed":not failed}
                    browser.close()
    if opts.artifacts:
        (opts.artifacts / ("result-" + eng + ".json")).write_text(json.dumps(results,ensure_ascii=False,indent=2)+"\n")
    print(json.dumps(results,ensure_ascii=False),flush=True)
    return int(failed)

if __name__=="__main__":
    raise SystemExit(main())
