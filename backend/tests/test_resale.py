"""再售披露（169-4）HTTP 与版本规则测试：

- 只暴露已结清、归商家的四件退回件，来源链（订单/退款/仓检）可经既有 API 回看；
- 卡片按 件号+版次 识别；确认强制当前版次，R2→R3 更正后旧确认 409；
- 已承认披露按 (件号,版次) 快照归档；测试复位可重复。
"""
import os

import pytest
from fastapi.testclient import TestClient

# 测试中关闭图片可控延迟（延迟本身由 verify/resale_verify.cjs 在浏览器验证阶段使用）
os.environ.setdefault("RESALE_PHOTO_DELAY", "0")

from app.main import app  # noqa: E402


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def _token(client: TestClient, username: str) -> str:
    r = client.post("/api/auth/login", json={"username": username, "password": "demo123"})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def _h(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def test_catalog_four_settled_merchant_items_with_origin(client):
    r = client.get("/api/resale/items")
    assert r.status_code == 200, r.text
    items = r.json()["items"]
    assert {i["item_id"] for i in items} == {"T1", "T2", "T3", "T4"}
    by = {i["item_id"]: i for i in items}
    assert (by["T2"]["current_rev"], by["T2"]["conclusion"],
            by["T2"]["natural_width"], by["T2"]["natural_height"]) == ("R2", "底角磨损", 220, 520)
    assert (by["T1"]["current_rev"], by["T1"]["natural_width"], by["T1"]["natural_height"]) == ("R7", 460, 340)
    assert (by["T3"]["current_rev"], by["T3"]["natural_width"], by["T3"]["natural_height"]) == ("R4", 580, 260)
    assert (by["T4"]["current_rev"], by["T4"]["natural_width"], by["T4"]["natural_height"]) == ("R1", 420, 280)
    for i in items:
        p = i["provenance"]
        assert p["settled"] is True and p["owner"] == "merchant"
        assert p["source_status"] == "SETTLED_MERCHANT_OWNED"
        assert p["order_id"].startswith("O-RS-") and p["refund_id"].startswith("RF-RS-")
        assert p["inspection_id"].startswith("WI-RS-") and p["rma_id"].startswith("RMA-RS-")


def test_photo_endpoint_returns_original_png_bytes(client):
    r = client.get("/api/resale/photos/T2.png")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("image/png")
    assert r.headers.get("x-photo-natural") == "220x520"
    from pathlib import Path
    asset = Path(__file__).resolve().parents[1] / "app" / "resale_assets" / "photos" / "T2.png"
    assert r.content == asset.read_bytes()
    assert client.get("/api/resale/photos/NOPE.png").status_code == 404


def test_origin_chain_visible_in_core_rma_and_reconcile(client):
    lin = _token(client, "lin")  # T2 原订单付款人/顾客
    r = client.get("/api/rmas/RMA-RS-T2", headers=_h(lin))
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["status"] == "COMPLETED" and d["type"] == "RETURN_REFUND"
    assert d["order_id"] == "O-RS-T2"
    assert d["refunds"][0]["id"] == "RF-RS-T2" and d["refunds"][0]["status"] == "SUCCESS"
    assert d["refunds"][0]["amount_fen"] == 8900  # T2 原实付
    assert d["items"][0]["inspect_status"] == "PASSED"
    assert "底角" in d["items"][0]["inspect_note"] and "磨损" in d["items"][0]["inspect_note"]
    admin = _token(client, "admin")
    rep = client.get("/api/ops/reconcile", headers=_h(admin)).json()
    assert rep["ok"], [c for c in rep["checks"] if not c["ok"]]


def test_guest_accept_version_guard_correction_and_archive(client):
    client.post("/api/resale/test/reset")
    gh = {"X-Resale-Guest": "pytest-guest-001"}

    # 游客按当前 R2 确认
    r = client.post("/api/resale/items/T2/accept", json={"rev": "R2"}, headers=gh)
    assert r.status_code == 200, r.text
    assert r.json()["acceptance"]["rev"] == "R2"
    # 幂等：重复确认同版不产生第二条
    r2 = client.post("/api/resale/items/T2/accept", json={"rev": "R2"}, headers=gh)
    assert r2.status_code == 200

    # 测试接口模拟仓检更正 R2 -> R3（与 window.correctDisclosure 同语义）
    r = client.post("/api/resale/test/correct", json={"item_id": "T2", "rev": "R3"})
    assert r.status_code == 200, r.text
    assert r.json()["current_rev"] == "R3"

    # 旧版 R2 确认被服务端拒绝
    r = client.post("/api/resale/items/T2/accept", json={"rev": "R2"}, headers=gh)
    assert r.status_code == 409 and r.json()["code"] == "VERSION_CHANGED", r.text

    # 卡片状态：最新承认是旧版 -> revision_stale
    item = client.get("/api/resale/items/T2", headers=gh).json()
    assert item["current_rev"] == "R3" and item["revision_stale"] is True
    assert item["my_acceptance"] is None

    # 按 R3 重新确认
    r = client.post("/api/resale/items/T2/accept", json={"rev": "R3"}, headers=gh)
    assert r.status_code == 200, r.text
    assert r.json()["item"]["my_acceptance"]["rev"] == "R3"

    # 归档：R2 旧承认快照（结论仍为“底角磨损”）与 R3 新承认并存
    acc = client.get("/api/resale/acceptances", headers=gh).json()["acceptances"]
    t2 = [a for a in acc if a["item_id"] == "T2"]
    revs = sorted(a["rev"] for a in t2)
    assert revs == ["R2", "R3"], revs
    r2snap = next(a for a in t2 if a["rev"] == "R2")
    assert r2snap["conclusion_snapshot"] == "底角磨损"
    assert r2snap["natural_width"] == 220 and r2snap["natural_height"] == 520
    assert r2snap["order_id"] == "O-RS-T2" and r2snap["refund_id"] == "RF-RS-T2"


def test_logged_in_buyer_identity_and_revise_role_guard(client):
    client.post("/api/resale/test/reset")
    buyer = _token(client, "buyer")
    hb = _h(buyer)
    r = client.post("/api/resale/items/T1/accept", json={"rev": "R7"}, headers=hb)
    assert r.status_code == 200 and r.json()["acceptance"]["identity_kind"] == "user"

    # 正式更正路径需要仓管角色：无令牌 401、顾客 403、仓管 200
    assert client.post("/api/resale/items/T1/revise", json={"rev": "R9"}).status_code == 401
    assert client.post("/api/resale/items/T1/revise", json={"rev": "R9"}, headers=hb).status_code == 403
    wh = _token(client, "wh01")
    r = client.post("/api/resale/items/T1/revise", json={"rev": "R9", "note": "pytest 仓检更正"}, headers=_h(wh))
    assert r.status_code == 200, r.text
    assert r.json()["current_rev"] == "R9"

    # 复位恢复附件初始状态
    r = client.post("/api/resale/test/reset")
    assert r.status_code == 200 and r.json()["ok"] is True
    t1 = next(i for i in client.get("/api/resale/items").json()["items"] if i["item_id"] == "T1")
    assert t1["current_rev"] == "R7"
    assert client.get("/api/resale/acceptances", headers=hb).json()["acceptances"] == []
