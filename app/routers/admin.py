"""
admin.py — 用户管理、备份与恢复、系统设置、导入导出
"""
from __future__ import annotations

import csv
import hashlib
import io
import json
import os
import secrets
import sqlite3
import tempfile
import time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.access import read_snapshot, require_vehicle
from app.auth import require_admin, get_current_user, user_brief
from app.constants import EXPENSE_CATEGORIES, norm_charge_type
from app.database import (
    AppSetting,
    DATABASE_URL,
    Expense,
    PeriodSummary,
    Record,
    Reminder,
    SegmentMark,
    User,
    Vehicle,
    VehicleMember,
    engine,
    run_migrations,
    get_db,
    get_setting,
    hash_password,
    set_setting,
)
from app.routers.auth import USERNAME_RE
from app.services import ledger_from_session, load_ledger, segment_mark_note, users_map
from app.services import CHARGE_LABEL, bump, iso, log_activity, record_dict, seal_legacy_segment_marks, summary_dict, vehicle_dict

router = APIRouter(prefix="/api", tags=["admin"])

DB_PATH = DATABASE_URL.replace("sqlite:///", "", 1) if DATABASE_URL.startswith("sqlite") else ""
BACKUP_DIR = Path(os.getenv("BACKUP_DIR") or (Path(DB_PATH).parent / "backups" if DB_PATH else "backups"))
BACKUP_KEEP = int(os.getenv("BACKUP_KEEP", "14"))


# ---------- 用户 ----------


class UserCreateIn(BaseModel):
    username: str = Field(..., min_length=2, max_length=32)
    password: str = Field(..., min_length=6, max_length=128)
    display_name: str = Field("", max_length=32)
    role: Literal["admin", "member"] = "member"


class UserUpdateIn(BaseModel):
    display_name: Optional[str] = Field(None, max_length=32)
    role: Optional[Literal["admin", "member"]] = None
    is_active: Optional[bool] = None
    password: Optional[str] = Field(None, min_length=6, max_length=128)


@router.get("/admin/users")
def list_users(_: User = Depends(require_admin), db: Session = Depends(get_db)):
    rows = db.scalars(select(User).order_by(User.id))
    out = []
    for u in rows:
        n = db.scalar(select(func.count()).select_from(VehicleMember).where(VehicleMember.user_id == u.id))
        out.append({**user_brief(u), "role": u.role, "is_active": u.is_active, "vehicle_count": n,
                    "created_at": iso(u.created_at)})
    return out


@router.post("/admin/users")
def create_user(body: UserCreateIn, _: User = Depends(require_admin), db: Session = Depends(get_db)):
    name = body.username.strip()
    if not USERNAME_RE.match(name):
        raise HTTPException(400, "用户名只能包含字母、数字、下划线、点和短横线，2–32 位")
    if db.scalar(select(User).where(User.username == name)):
        raise HTTPException(409, "用户名已存在")
    u = User(username=name, password_hash=hash_password(body.password), display_name=body.display_name.strip(),
             role=body.role)
    db.add(u)
    db.commit()
    return user_brief(u)


@router.put("/admin/users/{uid}")
def update_user(uid: int, body: UserUpdateIn, admin: User = Depends(require_admin), db: Session = Depends(get_db)):
    u = db.get(User, uid)
    if not u:
        raise HTTPException(404, "用户不存在")
    if u.id == admin.id and (body.role == "member" or body.is_active is False):
        raise HTTPException(400, "不能停用或降级自己")
    if body.display_name is not None:
        u.display_name = body.display_name.strip()
    if body.role is not None:
        u.role = body.role
    if body.is_active is not None:
        u.is_active = body.is_active
        u.credentials_version += 1
    if body.password:
        u.password_hash = hash_password(body.password)
        u.credentials_version += 1
    db.commit()
    return {"ok": True}


@router.get("/admin/system")
def system_info(_: User = Depends(require_admin), db: Session = Depends(get_db)):
    size = os.path.getsize(DB_PATH) if DB_PATH and os.path.exists(DB_PATH) else None
    backups = sorted(BACKUP_DIR.glob("voltane-*.db"), reverse=True) if BACKUP_DIR.exists() else []
    orphan = db.scalars(select(Vehicle).where(~Vehicle.id.in_(
        select(VehicleMember.vehicle_id).where(VehicleMember.role == "owner"))))
    return {
        "db_size": size,
        "users": db.scalar(select(func.count()).select_from(User)),
        "vehicles": db.scalar(select(func.count()).select_from(Vehicle)),
        "records": db.scalar(select(func.count()).select_from(Record).where(Record.deleted_at.is_(None))),
        "backups": [{"name": b.name, "size": b.stat().st_size,
                     "mtime": datetime.fromtimestamp(b.stat().st_mtime).isoformat(timespec="minutes")}
                    for b in backups],
        "backup_keep": BACKUP_KEEP,
        "allow_signup": get_setting(db, "allow_signup", "false") == "true",
        "orphan_vehicles": [{"id": v.id, "name": v.name} for v in orphan],
    }


class SettingsIn(BaseModel):
    allow_signup: Optional[bool] = None


@router.put("/admin/settings")
def admin_settings(body: SettingsIn, _: User = Depends(require_admin), db: Session = Depends(get_db)):
    if body.allow_signup is not None:
        set_setting(db, "allow_signup", "true" if body.allow_signup else "false")
    db.commit()
    return {"ok": True}


class AssignOwnerIn(BaseModel):
    user_id: int


@router.post("/admin/vehicles/{vid}/owner")
def assign_owner(vid: int, body: AssignOwnerIn, _: User = Depends(require_admin), db: Session = Depends(get_db)):
    """车主账号丢失时，管理员把车转给别人，避免数据成为孤儿。"""
    if not db.get(Vehicle, vid) or not db.get(User, body.user_id):
        raise HTTPException(404, "车辆或用户不存在")
    m = db.get(VehicleMember, (vid, body.user_id))
    if m:
        m.role = "owner"
    else:
        db.add(VehicleMember(vehicle_id=vid, user_id=body.user_id, role="owner"))
    db.commit()
    return {"ok": True}


# ---------- 备份与恢复 ----------


def backup_to(path: str) -> None:
    src = sqlite3.connect(DB_PATH)
    dst = sqlite3.connect(path)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


def auto_backup() -> Optional[str]:
    """每日自动备份到 data/backups，保留 BACKUP_KEEP 份。当天已有备份时跳过。"""
    if not DB_PATH or not os.path.exists(DB_PATH):
        return None
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    name = BACKUP_DIR / f"voltane-{date.today():%Y%m%d}.db"
    if name.exists():
        return None
    tmp = str(name) + ".tmp"
    backup_to(tmp)
    os.replace(tmp, name)
    for old in sorted(BACKUP_DIR.glob("voltane-*.db"), reverse=True)[BACKUP_KEEP:]:
        old.unlink(missing_ok=True)
    return str(name)


@router.post("/admin/backup")
def download_backup(tasks: BackgroundTasks, _: User = Depends(require_admin)):
    if not DB_PATH:
        raise HTTPException(400, "当前数据库不支持在线备份")
    fd, path = tempfile.mkstemp(prefix="voltane-backup-", suffix=".db")
    os.close(fd)
    backup_to(path)
    tasks.add_task(os.unlink, path)
    return FileResponse(path, filename=f"voltane-{datetime.now():%Y%m%d-%H%M}.db",
                        media_type="application/octet-stream")


@router.post("/admin/restore")
async def restore_backup(file: UploadFile = File(...), _: User = Depends(require_admin)):
    """用上传的备份覆盖当前数据库：先校验是本应用的 SQLite 文件，覆盖前自动再备份一次当前库。"""
    if not DB_PATH:
        raise HTTPException(400, "当前数据库不支持恢复")
    data = await file.read()
    if not data.startswith(b"SQLite format 3\x00"):
        raise HTTPException(400, "不是有效的 SQLite 备份文件")
    fd, tmp = tempfile.mkstemp(prefix="voltane-restore-", suffix=".db")
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    try:
        con = sqlite3.connect(tmp)
        tables = {r[0] for r in con.execute("select name from sqlite_master where type='table'")}
        con.close()
        if not {"users", "vehicles", "records"} <= tables:
            raise HTTPException(400, "备份文件里没有本应用的数据表")
        BACKUP_DIR.mkdir(parents=True, exist_ok=True)
        backup_to(str(BACKUP_DIR / f"before-restore-{int(time.time())}.db"))
        src = sqlite3.connect(tmp)
        dst = sqlite3.connect(DB_PATH)
        try:
            src.backup(dst)
        finally:
            dst.close()
            src.close()
    finally:
        os.unlink(tmp)
    engine.dispose()
    # 旧版本的备份要补跑迁移，否则要等下次重启才生效
    run_migrations()
    from app.services import _cache

    _cache.clear()
    return {"ok": True}


# ---------- 导出 ----------

RECORD_CSV = [
    ("occurred_at", "时间"), ("kind", "类型"), ("odometer_km", "里程"), ("fuel_grade", "标号"),
    ("fuel_liters", "加油量L"), ("fuel_unit_price", "油价"), ("fuel_is_full", "加满"),
    ("fuel_level_before_pct", "加油前油量%"), ("charge_type", "充电方式"), ("charge_kwh", "充电量kWh"),
    ("charge_unit_price", "电价"), ("charge_to_limit", "充到上限"), ("soc_before_pct", "开始SOC"),
    ("soc_after_pct", "结束SOC"), ("amount_cents", "花费金额"), ("extra_fee_cents", "附加费"),
    ("place_name", "地点"), ("missed_before", "漏记"), ("snapshot_tag", "快照标签"), ("note", "备注"),
]


def _cents(x):
    return f"{x / 100:.2f}" if x is not None else ""


def _segment_ranges(ledger):
    return {(s.energy, s.end_id): s.start_id for group in
            (ledger.fuel_segments, ledger.elec_segments, ledger.combined_segments) for s in group}


def export_marks(db, v, record_ids):
    result = []
    marks = db.scalars(select(SegmentMark).where(SegmentMark.vehicle_id == v.id)).all()
    if not marks:
        return result
    ranges = _segment_ranges(load_ledger(db, v))
    for mark in marks:
        if mark.end_record_id not in record_ids:
            continue
        try:
            note = json.loads(mark.note)
        except (TypeError, ValueError):
            note = None
        if isinstance(note, dict) and "segment_start_id" in note:
            start, text = note["segment_start_id"], note.get("note", "")
        else:
            start, text = ranges.get((mark.energy, mark.end_record_id)), mark.note or ""
        if start in record_ids:
            result.append({"start_record_id": start, "end_record_id": mark.end_record_id,
                           "energy": mark.energy, "tag": mark.tag, "excluded": mark.excluded, "note": text,
                           "active": ranges.get((mark.energy, mark.end_record_id)) == start})
    return result


@router.get("/export")
def export(vehicle_id: int, format: Literal["json", "csv", "expenses_csv"] = "json",
           user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id)
    recs = list(db.scalars(select(Record).where(Record.vehicle_id == v.id, Record.deleted_at.is_(None))
                           .order_by(Record.occurred_at, Record.id)))
    exps = list(db.scalars(select(Expense).where(Expense.vehicle_id == v.id, Expense.deleted_at.is_(None))
                           .order_by(Expense.occurred_at, Expense.id)))
    stamp = datetime.now().strftime("%Y%m%d")
    if format == "json":
        from app.services import expense_dict

        authors = users_map(db, {a for row in (*recs, *exps) for a in (row.created_by, row.updated_by)})
        data = {
            "app": "voltane", "version": 2, "exported_at": datetime.now().isoformat(timespec="seconds"),
            "vehicle": vehicle_dict(v),
            "records": [{**record_dict(r, authors), "occurred_at": r.occurred_at.isoformat()} for r in recs],
            "expenses": [{**expense_dict(e, authors), "occurred_at": e.occurred_at.isoformat()} for e in exps],
            "segment_marks": export_marks(db, v, {r.id for r in recs}),
            "summaries": [summary_dict(s) for s in db.scalars(select(PeriodSummary).where(
                PeriodSummary.vehicle_id == v.id, PeriodSummary.deleted_at.is_(None)))],
            "reminders": [{c.name: _jsonable(getattr(r, c.name)) for c in Reminder.__table__.columns}
                          for r in db.scalars(select(Reminder).where(Reminder.vehicle_id == v.id))],
        }
        body = json.dumps(data, ensure_ascii=False, indent=1)
        return Response(body, media_type="application/json", headers={
            "Content-Disposition": f"attachment; filename=voltane-{v.id}-{stamp}.json"})
    buf = io.StringIO()
    buf.write("﻿")
    w = csv.writer(buf)
    if format == "csv":
        w.writerow([label for _, label in RECORD_CSV])
        for r in recs:
            row = []
            for f, _ in RECORD_CSV:
                val = getattr(r, f)
                if f.endswith("_cents"):
                    val = _cents(val)
                elif f == "occurred_at":
                    val = r.occurred_at.strftime("%Y-%m-%d %H:%M")
                elif f == "kind":
                    val = {"fuel": "加油", "charge": "充电", "snapshot": "快照"}[val]
                elif f == "charge_type":
                    val = CHARGE_LABEL.get(val or "", "")
                elif isinstance(val, bool):
                    val = "是" if val else ""
                row.append("" if val is None else val)
            w.writerow(row)
        name = f"voltane-{v.id}-records-{stamp}.csv"
    else:
        w.writerow(["时间", "分类", "名称", "金额", "里程", "商家", "开始日期", "结束日期", "备注"])
        for e in exps:
            w.writerow([e.occurred_at.strftime("%Y-%m-%d %H:%M"), EXPENSE_CATEGORIES.get(e.category, e.category),
                        e.title, _cents(e.amount_cents), e.odometer_km, e.vendor, iso(e.period_start) or "",
                        iso(e.period_end) or "", e.note])
        name = f"voltane-{v.id}-expenses-{stamp}.csv"
    return Response(buf.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f"attachment; filename={name}"})


def _jsonable(x):
    if isinstance(x, (datetime, date)):
        return x.isoformat()
    return x


# ---------- 导入（本应用导出的 JSON） ----------


def _import_stamp(row) -> str:
    values = []
    for column in row.__table__.columns:
        value = getattr(row, column.name)
        if column.name == "origin_author" and value is None:
            continue  # 保持旧版本批次指纹可核验
        if value is not None and column.type.python_type is float:
            value = float(value)
        values.append(_jsonable(value))
    return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


@router.post("/import")
async def import_json(vehicle_id: int, file: UploadFile = File(...), user: User = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """按普通表单的校验规则整批导入。批次清单记录新行的身份与初始状态。"""
    from app.routers.expenses import ExpenseIn, ReminderBody, _apply_expense, _apply_reminder
    from app.routers.records import MarkIn, RecordIn, SummaryIn, _apply_summary, _check_kind, _fill

    v, _ = require_vehicle(db, user, vehicle_id, "owner")
    if v.is_archived:
        raise HTTPException(403, "车辆已归档，不能导入")
    try:
        data = json.loads((await file.read()).decode("utf-8-sig"))
    except (ValueError, UnicodeDecodeError) as exc:
        raise HTTPException(400, "文件不是有效的 JSON") from exc
    if not isinstance(data, dict) or data.get("app") != "voltane" or data.get("version", 1) not in (1, 2):
        raise HTTPException(400, "不支持的油电簿导出格式")
    members = dict(db.execute(select(User.username, User.id).join(VehicleMember, VehicleMember.user_id == User.id)
                              .where(VehicleMember.vehicle_id == v.id)).all())
    record_map = {}
    batch = secrets.token_hex(12)
    groups = {key: [] for key in ("records", "expenses", "summaries", "reminders")}
    seal_legacy_segment_marks(db, v)
    saved_summaries = db.scalars(select(PeriodSummary).where(PeriodSummary.vehicle_id == v.id,
                                 PeriodSummary.deleted_at.is_(None))).all()
    for key, rows in groups.items():
        entries = data.get(key, [])
        if not isinstance(entries, list):
            raise HTTPException(400, f"{key} 必须是列表，本批未导入")
        for i, entry in enumerate(entries, 1):
            try:
                if not isinstance(entry, dict):
                    raise ValueError("需要对象")
                fields = {**entry, "vehicle_id": v.id, "client_id": None, "version": None}
                if key == "records":
                    if fields.get("paid_cents") is not None:
                        fields["amount_cents"] = fields["paid_cents"]
                    fields["charge_type"] = norm_charge_type(fields.get("charge_type"))
                    body = RecordIn(**{**fields, "source": "import"})
                    _check_kind(v, body.kind)
                    row = Record(vehicle_id=v.id, created_by=user.id, updated_by=user.id, import_batch_id=batch)
                    _fill(row, body, v)
                    row.place_name = body.place_name
                elif key == "expenses":
                    row = Expense(vehicle_id=v.id, created_by=user.id, updated_by=user.id, import_batch_id=batch)
                    _apply_expense(row, ExpenseIn(**fields))
                elif key == "summaries":
                    row = PeriodSummary(vehicle_id=v.id, created_by=user.id, updated_by=user.id)
                    _apply_summary(row, SummaryIn(**fields), [*saved_summaries, *rows])
                else:
                    row = Reminder(vehicle_id=v.id, created_by=user.id)
                    _apply_reminder(row, ReminderBody(**fields))
                if key in ("records", "expenses"):
                    author = entry.get("created_by")
                    if isinstance(author, dict):
                        username, name = author.get("username"), author.get("name")
                        if not isinstance(username, str) or not 0 < len(username) <= 64:
                            raise ValueError("无效原记录人")
                        if name is not None and (not isinstance(name, str) or len(name) > 128):
                            raise ValueError("无效原记录人名称")
                        row.created_by = members.get(username)
                        row.origin_author = json.dumps({"username": username, "name": name or username}, ensure_ascii=False)
                    elif author is None:
                        row.created_by = None  # 旧导出没有署名，不把历史记录归给导入者
                    else:
                        raise ValueError("无效原记录人")
                if key == "records" and (data.get("version") == 2 or "id" in entry):
                    old_id = entry.get("id")
                    if type(old_id) is not int or old_id <= 0 or old_id in record_map:
                        raise ValueError("源记录 ID 无效或重复")
                    record_map[old_id] = row
            except (ValueError, TypeError, HTTPException) as exc:
                raise HTTPException(400, f"{key} 第 {i} 项无效，本批未导入") from exc
            db.add(row)
            rows.append(row)
    if not any(groups.values()):
        raise HTTPException(400, "文件中没有可导入的数据")
    db.flush()
    manifest = {key: [[row.id, _import_stamp(row)] for row in rows] for key, rows in groups.items()}
    marks = data.get("segment_marks", [])
    if not isinstance(marks, list):
        raise HTTPException(400, "区间标记必须是列表，本批未导入")
    ranges = _segment_ranges(ledger_from_session(db, v)) if marks else {}
    mark_rows, seen = [], set()
    for i, entry in enumerate(marks, 1):
        try:
            body = MarkIn.model_validate({**entry, "vehicle_id": v.id})
            start, end = record_map[body.start_record_id], record_map[body.end_record_id]
            key = (end.id, body.energy)
            if start.id == end.id or key in seen:
                raise ValueError("重复或无效区间")
            active = entry.get("active", True)
            if type(active) is not bool:
                raise ValueError("无效标记状态")
            if active != (ranges.get((body.energy, end.id)) == start.id):
                raise HTTPException(409, f"第 {i} 个标记在目标账本中的区间已变化，本批未导入。"
                                   "请核对车辆参数或导入空车辆，避免改变统计口径。")
            seen.add(key)
            mark = SegmentMark(vehicle_id=v.id, end_record_id=end.id, energy=body.energy,
                               tag=body.tag, excluded=body.excluded, updated_by=user.id,
                               note=segment_mark_note(start.id, body.note))
            db.add(mark)
            mark_rows.append(mark)
        except (KeyError, TypeError, ValueError) as exc:
            raise HTTPException(400, f"区间标记第 {i} 项无效，本批未导入") from exc
    db.flush()
    if mark_rows:
        manifest["segment_marks"] = [[m.end_record_id, m.energy, _import_stamp(m)] for m in mark_rows]
    manifest["_created_at"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
    set_setting(db, f"import:{v.id}:{batch}", json.dumps(manifest))
    bump(v)
    log_activity(db, v.id, user, "create", "import", None, f"导入 {sum(map(len, groups.values()))} 项")
    db.commit()
    return {"batch": batch, "segment_marks": len(mark_rows), **{key: len(rows) for key, rows in groups.items()}}


@router.get("/import/batches", dependencies=[Depends(read_snapshot)])
def import_batches(vehicle_id: int, offset: int = Query(0, ge=0), user: User = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Return counts, not the row fingerprints. Old receipts have no creation timestamp."""
    v, _ = require_vehicle(db, user, vehicle_id, "owner")
    prefix = f"import:{v.id}:"
    fields = ("records", "expenses", "summaries", "reminders", "segment_marks")
    created = func.json_extract(AppSetting.value, "$._created_at")
    # Only parse matching receipts; unrelated settings need not contain JSON.
    rows = db.execute(select(AppSetting.key, created,
                      *(func.json_array_length(AppSetting.value, "$." + k) for k in fields))
                      .where(AppSetting.key.startswith(prefix)).order_by(created.desc(), AppSetting.key.desc())
                      .offset(offset).limit(13)).all()
    return {"items": [{"batch": key[len(prefix):], "created_at": ts, **dict(zip(fields, (n or 0 for n in ns)))}
                      for key, ts, *ns in rows[:12]], "next_offset": offset + 12 if len(rows) > 12 else None}


@router.delete("/import/{batch}")
def undo_import(batch: str, vehicle_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    v, _ = require_vehicle(db, user, vehicle_id, "owner")
    if v.is_archived:
        raise HTTPException(403, "车辆已归档，不能撤销导入")
    receipt = db.get(AppSetting, f"import:{v.id}:{batch}")
    if not receipt:
        raise HTTPException(409, "没有可核对的批次清单，未删除任何数据")
    manifest = json.loads(receipt.value)
    counts = {}
    seal_legacy_segment_marks(db, v)
    protected = 0
    for end, energy, stamp in manifest.get("segment_marks", []):
        mark = db.get(SegmentMark, (v.id, end, energy))
        if mark and _import_stamp(mark) == stamp:
            db.delete(mark)
        else:
            protected += 1
    db.flush()
    # 保留用户后来修改或添加的标记及其两端记录，避免撤销导入留下孤立区间。
    anchors = set()
    for mark in db.scalars(select(SegmentMark).where(SegmentMark.vehicle_id == v.id)):
        anchors.add(mark.end_record_id)
        try:
            anchors.add(json.loads(mark.note)["segment_start_id"])
        except (KeyError, TypeError, ValueError):
            pass
    for key, model in (("records", Record), ("expenses", Expense), ("summaries", PeriodSummary), ("reminders", Reminder)):
        counts[key] = 0
        for rid, stamp in manifest[key]:
            row = db.get(model, rid)
            if not row or row.vehicle_id != v.id or (key == "records" and rid in anchors) or _import_stamp(row) != stamp:
                protected += 1
                continue
            db.delete(row)
            counts[key] += 1
    db.delete(receipt)
    bump(v)
    log_activity(db, v.id, user, "delete", "import", None, f"撤销导入 {sum(counts.values())} 项，跳过 {protected} 项")
    db.commit()
    return {**counts, "skipped": protected}
