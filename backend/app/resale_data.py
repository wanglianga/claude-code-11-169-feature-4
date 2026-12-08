"""再售披露（题目 169-4）的冻结样例数据与图片资产定位。

四件样品 T1..T4 与附件 ``fixture.zip/dist`` 逐字一致：件号、初始仓检版次、
检查结论、照片原始像素尺寸；照片延迟表与附件 ``dist/lab.json`` 相同
（T1=400 / T2=700 / T3=1000 / T4=1300 ms），用于在「同一机图片延迟」下
复现缺陷并验证保留尺寸后的布局稳定性。

本模块只放静态事实，不访问数据库；来源链播种见 ``resale_seed.py``，
业务与接口见 ``resale_service.py`` / ``routers/resale.py``。
"""
from __future__ import annotations

import json
import os
from pathlib import Path

PHOTO_DIR = Path(__file__).resolve().parent / "resale_assets" / "photos"

# [件号, 初始检查版次, 仓检结论（短）, 原图宽, 原图高, 主题色] —— 同附件 stock 行
FIXTURE_ITEMS: list[dict] = [
    {
        "item_id": "T1", "rev": "R7", "conclusion": "盒盖旧痕",
        "width": 460, "height": 340, "tint": "#c87661",
        "title": "再售退回件 T1 · 充电盒盒盖旧痕",
        "spec": "原耳机充电盒（曜石黑）· 横向实拍 460×340",
        "inspection_note": "仓检 R7：盒盖表面有多处旧划痕与使用痕，铰链功能正常，"
                           "盒体无开裂；照片为横向全景，可核对盒盖整体与边角。",
        "price_fen": 19900,
        "owner_user": "u_lin",
    },
    {
        "item_id": "T2", "rev": "R2", "conclusion": "底角磨损",
        "width": 220, "height": 520, "tint": "#5296aa",
        "title": "再售退回件 T2 · 底角磨损",
        "spec": "长条侧面照 · 原尺寸 220×520（狭长侧面）",
        "inspection_note": "仓检 R2：器物底角存在明显磨损与掉色，沿长条侧面可见磨损分布；"
                           "边角无开裂、无缺块。请打开完整图按 220×520 原尺寸核对底角。",
        "price_fen": 8900,
        "owner_user": "u_lin",
    },
    {
        "item_id": "T3", "rev": "R4", "conclusion": "吸盘缺一件",
        "width": 580, "height": 260, "tint": "#739069",
        "title": "再售退回件 T3 · 吸盘缺一件",
        "spec": "横向全景 · 原尺寸 580×260",
        "inspection_note": "仓检 R4：套装应含 3 个吸盘，实物仅见 2 个，缺 1 件；"
                           "其余主体完好。横向全景照可核对台面排布与缺口位置。",
        "price_fen": 12900,
        "owner_user": "u_he",
    },
    {
        "item_id": "T4", "rev": "R1", "conclusion": "外壳完好",
        "width": 420, "height": 280, "tint": "#b090b9",
        "title": "再售退回件 T4 · 外壳完好",
        "spec": "横向实拍 · 原尺寸 420×280",
        "inspection_note": "仓检 R1：外壳完整，无划痕、无变形，按键与接口正常；"
                           "照片为横向实拍，边角在完整图中可逐项核对。",
        "price_fen": 15900,
        "owner_user": "u_he",
    },
]

ITEM_IDS = [it["item_id"] for it in FIXTURE_ITEMS]
BY_ID = {it["item_id"]: it for it in FIXTURE_ITEMS}

# 与附件 dist/lab.json 的 delay_ms 完全一致
DEFAULT_PHOTO_DELAY_MS: dict[str, int] = {"T1": 400, "T2": 700, "T3": 1000, "T4": 1300}

# 测试接口 correctDisclosure('T2','R3') 模拟的仓检更正版内容。
# 照片仍为同一套 T2.png（220×520），只改参考版次与仓检说明 —— 布局尺寸不变。
CORRECTION_NOTES: dict[tuple[str, str], dict[str, str]] = {
    ("T2", "R3"): {
        "conclusion": "底角磨损 · R3 更正复核",
        "inspection_note": "仓检 R3 更正消息到达：仓管重新调取 T2 长条侧面照复核，"
                           "底角磨损范围与 R2 记录一致，边角无开裂、无缺块，结论维持『底角磨损』；"
                           "检查版次由 R2 升至 R3。买家此前对 T2/R2 的确认按旧版留存，"
                           "需按 R3 重新确认；R2 已承认披露仍可按原件与 R2 版本回看。",
    },
}


def photo_path(item_id: str) -> Path:
    """返回件号对应的照片文件（件号必须在冻结样品白名单内，杜绝路径穿越）。"""
    if item_id not in BY_ID:
        raise FileNotFoundError(f"未知再售件号: {item_id}")
    return PHOTO_DIR / f"{item_id}.png"


def photo_delay_ms(item_id: str) -> int:
    """图片可控延迟（毫秒）。

    默认使用附件同机延迟表；``RESALE_PHOTO_DELAY=0`` 关闭；
    ``RESALE_PHOTO_DELAY_MS`` 可传 JSON（如 ``{"T2":0}``）覆盖。
    """
    if os.environ.get("RESALE_PHOTO_DELAY", "").strip() in ("0", "off", "false", "False"):
        return 0
    raw = os.environ.get("RESALE_PHOTO_DELAY_MS")
    if raw:
        try:
            cfg = json.loads(raw)
            return max(0, int(cfg.get(item_id, 0)))
        except (ValueError, TypeError, json.JSONDecodeError):
            pass
    return int(DEFAULT_PHOTO_DELAY_MS.get(item_id, 0))
