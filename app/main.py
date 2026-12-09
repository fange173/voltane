"""
main.py — 应用装配：中间件、路由、静态资源、SPA 回退、后台任务
"""
from __future__ import annotations

import asyncio
import hashlib
import os
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from sqlalchemy import delete, text
from sqlalchemy.orm import Session

from app.auth import validate_signing_key
from app.database import ActivityLog, Expense, Record, SessionLocal, get_db, init_db, localnow, utcnow
from app.routers import admin, auth, expenses, records, stats, vehicles

STATIC_DIR = Path(__file__).parent / "static"
CSS_DIR = STATIC_DIR / "css"
JS_DIR = STATIC_DIR / "js"
TRASH_RETENTION_DAYS = int(os.getenv("TRASH_RETENTION_DAYS", "30"))
ACTIVITY_RETENTION_DAYS = int(os.getenv("ACTIVITY_RETENTION_DAYS", "180"))
ENABLE_DOCS = os.getenv("ENABLE_DOCS", "").lower() in ("1", "true", "yes")
APP_VERSION = "0.1.0"
# 只有不兼容的接口改动才加 1，iOS 客户端据此提示更新
API_VERSION = 1


def run_housekeeping() -> None:
    """每日自动备份、清理回收站和过期动态。"""
    try:
        admin.auto_backup()
    except Exception as exc:  # 备份失败不能影响服务
        print(f"[Voltane] 自动备份失败: {exc}")
    with SessionLocal() as db:
        cutoff = utcnow() - timedelta(days=TRASH_RETENTION_DAYS)
        db.execute(delete(Record).where(Record.deleted_at.is_not(None), Record.deleted_at < cutoff))
        db.execute(delete(Expense).where(Expense.deleted_at.is_not(None), Expense.deleted_at < cutoff))
        db.execute(delete(ActivityLog).where(ActivityLog.created_at < utcnow() - timedelta(days=ACTIVITY_RETENTION_DAYS)))
        db.commit()


async def _jobs_loop() -> None:
    while True:
        if datetime.now().hour >= 3:
            await asyncio.to_thread(run_housekeeping)
        await asyncio.sleep(600)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    validate_signing_key()
    init_db()
    task = asyncio.create_task(_jobs_loop()) if os.getenv("DISABLE_JOBS") != "1" else None
    yield
    if task:
        task.cancel()


app = FastAPI(
    title="Voltane",
    version=APP_VERSION,
    lifespan=lifespan,
    docs_url="/docs" if ENABLE_DOCS else None,
    redoc_url=None,
    openapi_url="/openapi.json" if ENABLE_DOCS else None,
)
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    resp = await call_next(request)
    base = {
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "X-Frame-Options": "DENY",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(self)",
        "Content-Security-Policy": (
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
            "connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; "
            "frame-ancestors 'none'"
        ),
    }
    for k, v in base.items():
        resp.headers.setdefault(k, v)
    if request.url.path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-store")
    return resp


@app.get("/api/health")
def health(db: Session = Depends(get_db)):
    try:
        db.execute(text("SELECT 1"))
        ok = True
    except Exception:
        ok = False
    body = {
        "ok": ok, "service": "voltane", "version": APP_VERSION, "api_version": API_VERSION,
        "tz": os.getenv("TZ") or time.tzname[0], "server_time": localnow().isoformat(timespec="seconds"),
    }
    return JSONResponse(body, status_code=200 if ok else 503)


for r in (auth.router, vehicles.router, records.router, expenses.router, stats.router, admin.router):
    app.include_router(r)


# ---------- 静态资源 ----------

# One coherent snapshot per process/release. Relative ES imports (including lazy
# imports) stay inside the same content-addressed directory, even across deploys.
def _assets():
    files = {f"js/{p.name}": p.read_bytes() for p in sorted(JS_DIR.glob("*.js"))}
    files["style.css"] = b"\n".join(p.read_bytes() for p in sorted(CSS_DIR.glob("*.css")))
    for name in ("icon.svg", "icon-192.png", "manifest.webmanifest"):
        files[name] = (STATIC_DIR / name).read_bytes()
    template = (STATIC_DIR / "index.html").read_bytes()
    worker = (STATIC_DIR / "sw.js").read_bytes()
    digest = hashlib.sha256(template + b"\0" + worker)
    for name, data in sorted(files.items()):
        digest.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
    version = digest.hexdigest()[:24]
    prefix = f"/static/v/{version}/"
    files["shell.html"] = template.replace(b"__ASSET_BASE__/", prefix.encode())
    sw = worker.decode().replace('"__CACHE_NAME__"', json.dumps("voltane-shell-" + version))
    sw = sw.replace('"__ASSET_LIST__"', json.dumps([prefix + name for name in files]))
    return version, files, sw


ASSET_VERSION, ASSETS, WORKER = _assets()
_CSS_TAG = '"' + hashlib.sha256(ASSETS["style.css"]).hexdigest()[:24] + '"'
_TYPES = {".js": "text/javascript", ".css": "text/css", ".html": "text/html",
          ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json"}


@app.get("/static/v/{version}/{asset:path}")
def versioned_asset(version: str, asset: str):
    if version != ASSET_VERSION or asset not in ASSETS:
        raise HTTPException(404, "此资源版本不可用，请刷新")
    return Response(ASSETS[asset], media_type=_TYPES[Path(asset).suffix],
                    headers={"Cache-Control": "public, max-age=31536000, immutable"})


@app.get("/static/style.css")
def style_css(request: Request):
    # Old shells still use this URL. Keep their conditional requests inexpensive too.
    headers = {"Cache-Control": "no-cache", "ETag": "W/" + _CSS_TAG, "Vary": "Accept-Encoding"}
    tags = {part.strip().removeprefix("W/") for part in request.headers.get("if-none-match", "").split(",")}
    if _CSS_TAG in tags or "*" in tags:
        return Response(status_code=304, headers=headers)
    return Response(ASSETS["style.css"], media_type="text/css", headers=headers)


class NoCacheStatic(StaticFiles):
    """旧版未带指纹的资源仍需重新验证。"""

    async def get_response(self, path, scope):
        resp = await super().get_response(path, scope)
        if path.endswith((".js", ".css", ".webmanifest")):
            resp.headers["Cache-Control"] = "no-cache"
        return resp


@app.get("/static/index.html", include_in_schema=False)
def legacy_html():
    return HTMLResponse(ASSETS["shell.html"], headers={"Cache-Control": "no-cache"})


@app.get("/static/sw.js", include_in_schema=False)
def legacy_worker():
    return service_worker()


app.mount("/static", NoCacheStatic(directory=STATIC_DIR), name="static")


@app.get("/sw.js")
def service_worker():
    return Response(WORKER, media_type="application/javascript",
                    headers={"Cache-Control": "no-cache", "Service-Worker-Allowed": "/"})


@app.get("/manifest.webmanifest")
def manifest():
    return FileResponse(STATIC_DIR / "manifest.webmanifest", media_type="application/manifest+json")


@app.get("/favicon.ico")
def favicon():
    return FileResponse(STATIC_DIR / "icon.svg", media_type="image/svg+xml")


@app.get("/{full_path:path}", response_class=HTMLResponse)
def spa(full_path: str):
    if full_path.startswith("api/"):
        return JSONResponse({"detail": "Not Found"}, status_code=404)
    return HTMLResponse(ASSETS["shell.html"], headers={"Cache-Control": "no-cache"})
