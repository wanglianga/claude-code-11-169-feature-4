"""再售披露领域服务：目录读取、按版次承认、仓检更正、归档回看与测试复位。

版本规则（题目 169-4）：
- 卡片以 (item_id, rev) 识别；``resale_items.current_rev`` 是服务参考的当前仓检版次。
- 买家只能对当前版次提交承认；旧版（如 T2/R2 在 R3 到达后）提交一律 409 VERSION_CHANGED。
- 承认写入 ``resale_acceptances`` 不可变快照（含当时结论/说明/照片尺寸/来源指针），
  因此仓检改版后，旧承认仍可按「原件 + 原版本」回看，不被新版覆盖。
"""
from __future__ import annotations

from typing import Any

from . import db, resale_data, resale_seed
from .domain import BusinessError


def _identity(actor: Any | None, guest_id: str | None) -> tuple[str, str, str | None]:
    if actor is not None:
        return actor.id, "user", actor.name
    gid = (guest_id or "").strip() or "anonymous"
    return f"guest:{gid}", "guest", None


def _photo_url(item_id: str) -> str:
    return f"/api/resale/photos/{item_id}.png"


def _version_dict(r: db.sqlite3.Row) -> dict[str, Any]:
    return {
        "rev": r["rev"],
        "conclusion": r["conclusion"],
        "note": r["inspection_note"],
        "photo_url": _photo_url(r["item_id"]) if "item_id" in r.keys() else None,
        "photo_file": r["photo_file"],
        "natural_width": r["natural_width"],
        "natural_height": r["natural_height"],
        "inspection_id": r["inspection_id"],
        "is_correction": bool(r["is_correction"]),
        "created_at": r["created_at"],
    }


def _item_payload(conn, row: db.sqlite3.Row, identity_key: str) -> dict[str, Any]:
    d = dict(row)
    iid = d["item_id"]
    versions = [_version_dict(r) for r in conn.execute(
        "SELECT * FROM resale_versions WHERE item_id=? ORDER BY id", (iid,)).fetchall()]
    accs = conn.execute(
        "SELECT rev, accepted_at, buyer_name FROM resale_acceptances "
        "WHERE item_id=? AND identity_key=? ORDER BY accepted_at DESC",
        (iid, identity_key)).fetchall()
    my_revs = [dict(a) for a in accs]
    my_current = next((a for a in my_revs if a["rev"] == d["current_rev"]), None)
    my_latest = my_revs[0] if my_revs else None
    provenance = {
        "rma_id": d["rma_id"],
        "order_id": d["order_id"],
        "order_line_id": d["order_line_id"],
        "unit_id": d["unit_id"],
        "unit_no": d["unit_no"],
        "refund_id": d["refund_id"],
        "inspection_id": d["inspection_id"],
        "sku_key": d["sku_key"],
        "owner": d["owner"],
        "source_status": d["source_status"],
        "inspected_at": d["inspected_at"],
        "refund_status": "SUCCESS",
        "refund_amount_fen": d["price_fen"],
        "settled": True,
    }
    return {
        "item_id": iid,
        "current_rev": d["current_rev"],
        "conclusion": d["conclusion"],
        "note": d["inspection_note"],
        "title": d["product_title"],
        "spec": d["spec_name"],
        "photo_url": _photo_url(iid),
        "photo_file": d["photo_file"],
        "natural_width": d["natural_width"],
        "natural_height": d["natural_height"],
        "tint": resale_data.BY_ID[iid]["tint"],
        "price_fen": d["price_fen"],
        "provenance": provenance,
        "versions": versions,
        "my_acceptance": my_current,          # 已承认「当前版」时非空
        "my_latest_acceptance": my_latest,    # 任意最近一次承认（可能是已过期旧版）
        "revision_stale": bool(my_latest and my_latest["rev"] != d["current_rev"]),
    }


def list_items(actor: Any | None = None, guest_id: str | None = None) -> dict[str, Any]:
    identity_key, _, _ = _identity(actor, guest_id)
    with db.txn() as conn:
        rows = conn.execute("SELECT * FROM resale_items ORDER BY item_id").fetchall()
        items = [_item_payload(conn, r, identity_key) for r in rows]
    return {"items": items, "identity": identity_key, "photo_delays_ms": resale_data.DEFAULT_PHOTO_DELAY_MS}


def get_item(item_id: str, actor: Any | None = None, guest_id: str | None = None) -> dict[str, Any]:
    if item_id not in resale_data.BY_ID:
        raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件不存在: {item_id}")
    identity_key, _, _ = _identity(actor, guest_id)
    with db.txn() as conn:
        row = conn.execute("SELECT * FROM resale_items WHERE item_id=?", (item_id,)).fetchone()
        if row is None:
            raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件尚未播种: {item_id}")
        return _item_payload(conn, row, identity_key)


def list_acceptances(actor: Any | None = None, guest_id: str | None = None) -> dict[str, Any]:
    identity_key, kind, name = _identity(actor, guest_id)
    with db.txn() as conn:
        rows = conn.execute(
            "SELECT * FROM resale_acceptances WHERE identity_key=? ORDER BY accepted_at DESC, id DESC",
            (identity_key,)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["photo_url"] = _photo_url(d["item_id"])
            d["identity_kind"] = kind
            out.append(d)
    return {"identity": identity_key, "acceptances": out}


def accept(item_id: str, rev: str, actor: Any | None = None, guest_id: str | None = None) -> dict[str, Any]:
    if item_id not in resale_data.BY_ID:
        raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件不存在: {item_id}")
    identity_key, kind, name = _identity(actor, guest_id)
    ts = db.now_iso()
    with db.txn() as conn:
        item = conn.execute("SELECT * FROM resale_items WHERE item_id=?", (item_id,)).fetchone()
        if item is None:
            raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件尚未播种: {item_id}")
        item = dict(item)
        if rev != item["current_rev"]:
            raise BusinessError(
                409, "VERSION_CHANGED",
                f"{item_id} 仓检版次已由 {rev} 更新为 {item['current_rev']}：原确认失效，请按新版次重新确认；"
                f"旧版 {rev} 的承认记录仍可在归档中按原件版本回看。",
                {"item_id": item_id, "requested_rev": rev, "current_rev": item["current_rev"]})
        ver = conn.execute("SELECT * FROM resale_versions WHERE item_id=? AND rev=?",
                            (item_id, rev)).fetchone()
        if ver is None:
            raise BusinessError(409, "VERSION_NOT_FOUND", f"仓检版次不存在: {item_id}/{rev}")
        # 幂等：同一买家对同件同版只保留一条承认快照
        existing = conn.execute(
            "SELECT * FROM resale_acceptances WHERE item_id=? AND rev=? AND identity_key=?",
            (item_id, rev, identity_key)).fetchone()
        if existing is None:
            conn.execute(
                "INSERT INTO resale_acceptances(item_id,rev,identity_key,identity_kind,buyer_name,"
                "conclusion_snapshot,note_snapshot,photo_file,natural_width,natural_height,"
                "order_id,refund_id,inspection_id,accepted_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (item_id, rev, identity_key, kind, name,
                 ver["conclusion"], ver["inspection_note"], ver["photo_file"],
                 ver["natural_width"], ver["natural_height"],
                 item["order_id"], item["refund_id"], item["inspection_id"], ts),
            )
        acc = conn.execute(
            "SELECT * FROM resale_acceptances WHERE item_id=? AND rev=? AND identity_key=?",
            (item_id, rev, identity_key)).fetchone()
    return {"ok": True, "acceptance": dict(acc), "item": get_item(item_id, actor, guest_id)}


def correct_version(item_id: str, rev: str, note: str | None = None,
                    actor: Any | None = None, source: str = "warehouse") -> dict[str, Any]:
    """仓检更正：把服务参考版次改为 rev（如 T2 R3），追加不可变版本行。

    与附件测试接口 ``correctDisclosure('T2','R3')`` 同语义；重复调用同版幂等。
    """
    if item_id not in resale_data.BY_ID:
        raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件不存在: {item_id}")
    it = resale_data.BY_ID[item_id]
    ts = db.now_iso()
    with db.txn() as conn:
        item = conn.execute("SELECT * FROM resale_items WHERE item_id=?", (item_id,)).fetchone()
        if item is None:
            raise BusinessError(404, "RESALE_ITEM_NOT_FOUND", f"再售件尚未播种: {item_id}")
        item = dict(item)
        existing = conn.execute("SELECT * FROM resale_versions WHERE item_id=? AND rev=?",
                                (item_id, rev)).fetchone()
        if existing is not None:
            new_rev = dict(existing)
        else:
            extra = resale_data.CORRECTION_NOTES.get((item_id, rev))
            conclusion = (note or {}).get("conclusion") if isinstance(note, dict) else None
            inspection_note = note if isinstance(note, str) and note.strip() else None
            if extra:
                conclusion = conclusion or extra["conclusion"]
                inspection_note = inspection_note or extra["inspection_note"]
            else:
                conclusion = conclusion or f"{it['conclusion']}（仓检更正 {rev}）"
                inspection_note = inspection_note or (
                    f"仓检更正消息：{item_id} 检查版次更新为 {rev}；照片仍为同一套实拍 "
                    f"{it['width']}×{it['height']}，请按新版次重新核对并确认。")
            conn.execute(
                "INSERT INTO resale_versions(item_id,rev,conclusion,inspection_note,photo_file,"
                "natural_width,natural_height,inspection_id,actor_id,is_correction,created_at) "
                "VALUES(?,?,?,?,?,?,?,?,?,1,?)",
                (item_id, rev, conclusion, inspection_note, f"{item_id}.png",
                 it["width"], it["height"], f"WI-RS-{item_id}",
                 actor.id if actor is not None else f"test-hook:{source}", ts),
            )
            new_rev = dict(conn.execute(
                "SELECT * FROM resale_versions WHERE item_id=? AND rev=?", (item_id, rev)).fetchone())
        conn.execute(
            "UPDATE resale_items SET current_rev=?, conclusion=?, inspection_note=?, updated_at=? "
            "WHERE item_id=?",
            (new_rev["rev"], new_rev["conclusion"], new_rev["inspection_note"], ts, item_id),
        )
    return {"ok": True, "item_id": item_id, "current_rev": rev, "version": new_rev,
            "item": get_item(item_id, actor, None)}


def reset_test_catalog() -> dict[str, Any]:
    """测试/复验复位：清空承认记录并把目录恢复到附件初始版次（T2=R2 等）。

    核心来源链（订单/退款/仓检/RESHELF）保持不变。
    """
    with db.txn() as conn:
        resale_seed.seed_resale_catalog(conn)
    return {"ok": True, "message": "再售披露测试数据已复位为附件初始状态（T1/R7 T2/R2 T3/R4 T4/R1，无承认记录）",
            "items": list_items()["items"]}
