"""播种四件再售样品的完整来源链与披露目录（题目 169-4）。

铁律：列表里的每件 Tn 都必须是「原售后中已经结清且归商家的退回件」。
因此这里在核心售后表中为每件样品落一条可追溯、且通过 ``domain.reconcile()``
全部不变量的历史链路：

  专属再售 SKU(RSKU-Tn, kind=RESALE) 期初新件 1
   -> 原订单 O-RS-Tn（lin/he 为原付款人）销售出库
   -> 退货退款单 RMA-RS-Tn（COMPLETED）+ 逐件验收 PASSED（仓检结论=附件结论）
   -> 退件运单到场 + append-only 事件时间线
   -> 退款 RF-RS-Tn SUCCESS + 钱账 OUT + 网关交易（按原实付全额退给原付款人）
   -> RESHELF 获准调整 ADJ-RS-Tn EXECUTED（隔离桶 -1 → 可售 +1，退回件归商家再上架）
   -> resale_items / resale_versions（初始版次 T1/R7、T2/R2、T3/R4、T4/R1）

库存台账按真实流向逐笔追加，余额与 products 计数一致；不触碰既有 5 个全新 SKU
与 O-SEED-* 订单，故既有测试/剧本/e2e 不受影响。
"""
from __future__ import annotations

import json
import sqlite3

from . import db, resale_data

RUN_ID = "resale-seed"

# 每件样品的历史时间锚点（相对当前天数），保证链路先后有序
_TIMELINE = {
    "T1": dict(order=62, delivered=60, apply=52, handover=51, inspect=50, refund=50, reshelf=49),
    "T2": dict(order=58, delivered=56, apply=48, handover=47, inspect=46, refund=46, reshelf=45),
    "T3": dict(order=40, delivered=38, apply=30, handover=29, inspect=28, refund=28, reshelf=27),
    "T4": dict(order=20, delivered=18, apply=12, handover=11, inspect=10, refund=10, reshelf=9),
}


def _ts(days: int, hour: int = 10, minute: int = 0) -> str:
    return db.iso_days_ago(days, hour).replace(f"{hour:02d}:00:00", f"{hour:02d}:{minute:02d}:00") \
        if minute else db.iso_days_ago(days, hour)


def seed_resale_provenance(c: sqlite3.Connection) -> None:
    for it in resale_data.FIXTURE_ITEMS:
        iid = it["item_id"]
        t = _TIMELINE[iid]
        price = it["price_fen"]
        owner = it["owner_user"]
        rev = it["rev"]

        oid = f"O-RS-{iid}"
        pay_no = f"PAY-RS-{iid}"
        line_id = f"L-RS-{iid}"
        unit_id = f"U-RS-{iid}"
        sku = f"RSKU-{iid}"
        rma_id = f"RMA-RS-{iid}"
        ri_id = f"RI-RS-{iid}"
        ret_sid = f"SHP-RS-RET-{iid}"
        tracking = f"RT-RS-{iid}"
        refund_id = f"RF-RS-{iid}"
        inspection_id = f"WI-RS-{iid}"
        adj_id = f"ADJ-RS-{iid}"
        unit_no = f"RS-{iid}-0001"

        t_order = _ts(t["order"], 9)
        t_paid = _ts(t["order"], 9, 2)
        t_delivered = _ts(t["delivered"], 15)
        t_apply = _ts(t["apply"], 19)
        t_hand = _ts(t["handover"], 16)
        t_arrive = _ts(t["inspect"], 9, 20)
        t_inspect = _ts(t["inspect"], 10, 30)
        t_refund = _ts(t["refund"], 14)
        t_close = _ts(t["refund"], 14, 5)
        t_reshelf = _ts(t["reshelf"], 11)

        title = f"{it['title']}（{it['spec'].split(' · ')[0]}）"
        spec = f"再售退回件 · {it['conclusion']} · 原图 {it['width']}×{it['height']}"

        # 1) 专属再售 SKU（RESALE 渠道，不进全新商品商城目录）
        c.execute(
            "INSERT INTO products(sku_key,product_id,model,title,spec_name,list_price_fen,"
            "stock_on_hand,stock_reserved,stock_quarantine,run_id,kind) "
            "VALUES(?,?,?,?,?,?,1,0,0,?, 'RESALE')",
            (sku, f"P-RESALE-{iid}", f"RESALE-{iid}", it["title"], spec, price, RUN_ID),
        )
        # 台账①：原新件期初在库 1
        c.execute(
            "INSERT INTO stock_ledger(ts,sku_key,delta_on_hand,delta_reserved,delta_quarantine,"
            "balance_on_hand,balance_reserved,balance_quarantine,reason,ref_type,ref_id,actor_id,note,run_id)"
            " VALUES(?,?,1,0,0,1,0,0,'OPENING_BALANCE','seed',?, 'system','再售样品原新件期初库存',?)",
            (t_order, sku, "seed:" + sku, RUN_ID),
        )
        # 台账②：原订单销售出库
        c.execute(
            "INSERT INTO stock_ledger(ts,sku_key,delta_on_hand,delta_reserved,delta_quarantine,"
            "balance_on_hand,balance_reserved,balance_quarantine,reason,ref_type,ref_id,actor_id,note,run_id)"
            " VALUES(?,?,-1,0,0,0,0,0,'SALE_OUT','order',?,?,'原订单销售出库（退回前）',?)",
            (t_delivered, sku, oid, owner, RUN_ID),
        )

        # 2) 原订单与快照行、具体件
        c.execute(
            "INSERT INTO orders(id,customer_id,payer_user_id,payment_no,status,total_fen,created_at,"
            "paid_at,delivered_at,delivery_proof,run_id) VALUES(?,?,?,?, 'DELIVERED',?,?,?,?,NULL,?)",
            (oid, owner, owner, pay_no, price, t_order, t_paid, t_delivered, RUN_ID),
        )
        c.execute(
            "INSERT INTO money_ledger(ts,direction,amount_fen,kind,ref_type,ref_id,payer_user_id,actor_id,"
            "note,idempotency_key,run_id) VALUES(?, 'IN',?, 'PURCHASE','order',?,?,?, '原订单实付（本地演练支付）',?,?)",
            (t_paid, price, oid, owner, owner, f"MONEY:PURCHASE:{oid}", RUN_ID),
        )
        c.execute(
            "INSERT INTO order_lines(id,order_id,sku_key,product_title,model,spec_name,unit_price_fen,"
            "qty,delivered_qty,run_id) VALUES(?,?,?,?,?,?,?,1,1,?)",
            (line_id, oid, sku, title, f"RESALE-{iid}", spec, price, RUN_ID),
        )
        c.execute(
            "INSERT INTO order_units(id,line_id,order_id,sku_key,unit_no,status,current_rma_id,run_id) "
            "VALUES(?,?,?,?,?, 'RETURNED_QUARANTINE',?,?)",
            (unit_id, line_id, oid, sku, unit_no, rma_id, RUN_ID),
        )

        # 3) 退货退款售后单（已办结）
        c.execute(
            "INSERT INTO rmas(id,run_id,customer_id,order_id,payer_user_id,type,reason,status,"
            "cs_actor_id,cs_decided_at,cs_note,delivery_known,commitment_protocol,created_at,updated_at,"
            "closed_at) VALUES(?,?,?,?,?, 'RETURN_REFUND',?, 'COMPLETED','u_chen',?,? ,1,"
            "'APPROVE_RESERVE_V1',?,?,?)",
            (rma_id, RUN_ID, owner, oid, owner,
             f"顾客退回（{it['conclusion']}），验收合格后按原实付退款；退回件归商家再售（样品 {iid}/{rev}）",
             t_apply, "客服核资格通过，30 日期限与规格均符合",
             t_apply, t_close, t_close),
        )
        c.execute(
            "INSERT INTO rma_items(id,rma_id,unit_id,line_id,sku_key,unit_no,unit_price_fen,"
            "inspect_status,inspect_note,discrepancy_note,inspect_actor_id,inspected_at,refund_eligible,"
            "review_status,run_id) VALUES(?,?,?,?,?,?,?, 'PASSED',?,NULL,'u_wang',?,1,'NONE',?)",
            (ri_id, rma_id, unit_id, line_id, sku, unit_no, price,
             f"仓检版次 {rev}（来源 {inspection_id}）：{it['inspection_note']}",
             t_inspect, RUN_ID),
        )

        def ev(action: str, ts: str, actor: str, role: str, detail: dict) -> None:
            c.execute(
                "INSERT INTO rma_events(rma_id,ts,actor_id,role,action,detail,run_id) VALUES(?,?,?,?,?,?,?)",
                (rma_id, ts, actor, role, action, json.dumps(detail, ensure_ascii=False), RUN_ID),
            )

        ev("APPLY", t_apply, owner, "customer", {"type": "RETURN_REFUND", "order_id": oid, "unit_no": unit_no})
        ev("CS_APPROVE", t_apply, "u_chen", "cs", {"note": "资格/期限/规格核验通过", "protocol": "APPROVE_RESERVE_V1"})
        ev("RETURN_HANDOVER", t_hand, owner, "customer", {"shipment_id": ret_sid, "tracking_no": tracking})
        c.execute(
            "INSERT INTO shipments(id,run_id,kind,rma_id,order_id,carrier,tracking_no,status,item_ids,qty,"
            "created_at,handed_at,arrived_at,delivered_at,actor_id,note) "
            "VALUES(?,?, 'RETURN',?,?, '本地演练承运（无真实快递）',?, 'ARRIVED',?,1,?,?,?,NULL,'u_wang',?)",
            (ret_sid, RUN_ID, rma_id, oid, tracking, json.dumps([ri_id]),
             t_hand, t_hand, t_arrive, "退件包裹到场登记，等待逐件仓检"),
        )
        ev("PACKAGE_ARRIVED", t_arrive, "u_wang", "warehouse", {"shipment_id": ret_sid, "tracking_no": tracking})
        ev("INSPECT_PASS", t_inspect, "u_wang", "warehouse",
           {"inspection_id": inspection_id, "rev": rev, "conclusion": it["conclusion"],
            "photo": f"/api/resale/photos/{iid}.png", "natural": f"{it['width']}x{it['height']}",
            "note": it["inspection_note"]})
        # 台账③：验收合格入隔离桶
        c.execute(
            "INSERT INTO stock_ledger(ts,sku_key,delta_on_hand,delta_reserved,delta_quarantine,"
            "balance_on_hand,balance_reserved,balance_quarantine,reason,ref_type,ref_id,actor_id,note,run_id)"
            " VALUES(?,?,0,0,1,0,0,1,'RETURN_IN_QUARANTINE','rma_item',?, 'u_wang','退回件仓检合格入隔离保管桶（不计可售）',?)",
            (t_inspect, sku, ri_id, RUN_ID),
        )

        # 4) 退款已结清（退给原付款人）+ 网关交易 + 钱账
        c.execute(
            "INSERT INTO refunds(id,run_id,rma_id,adjustment_id,payer_user_id,amount_fen,status,"
            "idempotency_key,gateway_ref,pay_mode,created_at,submitted_at,paid_at,query_count,last_query_at,note)"
            " VALUES(?,?,?,NULL,?,?, 'SUCCESS',?,?, 'SUCCESS',?,?,?,0,NULL,?)",
            (refund_id, RUN_ID, rma_id, owner, price, f"NORMAL:{rma_id}", refund_id,
             t_refund, t_refund, t_refund,
             "原订单合格退回件按原实付单价全额退款，已结清；退款后退回件归商家"),
        )
        c.execute(
            "INSERT INTO sim_gateway_txn(ref_no,amount_fen,state,mode,created_at,updated_at) "
            "VALUES(?,?, 'SUCCESS','SUCCESS',?,?)",
            (refund_id, price, t_refund, t_refund),
        )
        c.execute(
            "INSERT INTO money_ledger(ts,direction,amount_fen,kind,ref_type,ref_id,payer_user_id,actor_id,"
            "note,idempotency_key,run_id) VALUES(?, 'OUT',?, 'REFUND','refund',?,?, 'u_qian',?, ?,?)",
            (t_refund, price, refund_id, owner,
             f"退回件 {iid} 退款出款（原实付 {price/100:.2f} 元，已结清）",
             f"MONEY:REFUND:{refund_id}", RUN_ID),
        )
        ev("REFUND_DRAFT", t_refund, "u_qian", "finance", {"refund_id": refund_id, "amount_fen": price})
        ev("REFUND_PAID", t_refund, "u_qian", "finance", {"refund_id": refund_id, "amount_fen": price})
        ev("RMA_COMPLETED", t_close, "u_qian", "finance", {"reason": "退款已到原付款人，售后办结；退回件归商家"})

        # 5) RESHELF 获准调整并执行：隔离桶 -> 可售（再上架），台账④
        c.execute(
            "INSERT INTO adjustments(id,run_id,kind,ref_type,ref_id,payload,status,proposer_id,proposed_at,"
            "approver_id,approved_at,execute_actor_id,executed_at,note,result) "
            "VALUES(?,?,'RESHELF','resale_item',?,?,'EXECUTED','u_wang',?,'u_chen',?,'u_admin',?,?,?)",
            (adj_id, RUN_ID, iid,
             json.dumps({"sku_key": sku, "qty": 1, "item_id": iid, "inspection_rev": rev,
                         "inspection_id": inspection_id}, ensure_ascii=False),
             t_reshelf, t_reshelf, t_reshelf,
             "仓检合格、原退款已结清：退回件归商家，经 RESHELF 专项审批再上架进入再售披露",
             json.dumps({"balances": {"on_hand": 1, "reserved": 0, "quarantine": 0, "available": 1}},
                        ensure_ascii=False)),
        )
        c.execute(
            "INSERT INTO stock_ledger(ts,sku_key,delta_on_hand,delta_reserved,delta_quarantine,"
            "balance_on_hand,balance_reserved,balance_quarantine,reason,ref_type,ref_id,actor_id,note,run_id)"
            " VALUES(?,? ,1,0,-1,1,0,0,'ADJUST_RESHELF','adjustment',?, 'u_admin','获准再上架：隔离桶转可售（再售披露件）',?)",
            (t_reshelf, sku, adj_id, RUN_ID),
        )
        ev("ADJUSTMENT_REVIEW", t_reshelf, "u_chen", "cs",
           {"adjustment_id": adj_id, "decision": "APPROVE", "kind": "RESHELF", "item_id": iid})

    seed_resale_catalog(c)


def seed_resale_catalog(c: sqlite3.Connection) -> None:
    """写入 resale_items 当前参考版次与 resale_versions 初始版次（可重复调用：先清后插）。"""
    c.execute("DELETE FROM resale_acceptances")
    c.execute("DELETE FROM resale_versions")
    c.execute("DELETE FROM resale_items")
    now = db.now_iso()
    for it in resale_data.FIXTURE_ITEMS:
        iid = it["item_id"]
        t = _TIMELINE[iid]
        inspected_at = _ts(t["inspect"], 10, 30)
        c.execute(
            "INSERT INTO resale_items(item_id,rma_id,order_id,order_line_id,unit_id,refund_id,"
            "inspection_id,sku_key,product_title,spec_name,unit_no,owner,source_status,current_rev,"
            "conclusion,inspection_note,photo_file,natural_width,natural_height,price_fen,inspected_at,"
            "created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?, 'merchant','SETTLED_MERCHANT_OWNED',"
            "?,?,?,?,?,?,?,?,?,?)",
            (iid, f"RMA-RS-{iid}", f"O-RS-{iid}", f"L-RS-{iid}", f"U-RS-{iid}", f"RF-RS-{iid}",
             f"WI-RS-{iid}", f"RSKU-{iid}", it["title"], it["spec"], f"RS-{iid}-0001",
             it["rev"], it["conclusion"], it["inspection_note"], f"{iid}.png",
             it["width"], it["height"], it["price_fen"], inspected_at, inspected_at, now),
        )
        c.execute(
            "INSERT INTO resale_versions(item_id,rev,conclusion,inspection_note,photo_file,"
            "natural_width,natural_height,inspection_id,actor_id,is_correction,created_at) "
            "VALUES(?,?,?,?,?,?,?,?, 'u_wang',0,?)",
            (iid, it["rev"], it["conclusion"], it["inspection_note"], f"{iid}.png",
             it["width"], it["height"], f"WI-RS-{iid}", inspected_at),
        )


def seed_resale(c: sqlite3.Connection) -> None:
    """db.seed() 调用入口：来源链 + 目录。"""
    seed_resale_provenance(c)
