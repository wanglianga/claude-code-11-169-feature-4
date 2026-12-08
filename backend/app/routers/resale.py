"""再售披露页 API（题目 169-4）。

- 浏览/照片/归档对游客开放（与附件冻结页一致，冷开即可测量布局）；
  登录买家（如 buyer/lin）的承认记在其用户身份下，游客用 X-Resale-Guest 稳定 ID。
- 确认在服务端强制版次一致；仓检更正走 test/correct（兼容附件
  ``window.correctDisclosure('T2','R3')`` 测试接口）或仓库角色 revise。
"""
from __future__ import annotations

import time

from fastapi import APIRouter, Depends, Header
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from .. import resale_data, resale_service
from ..auth import Actor, actor_optional, current_actor
from ..domain import BusinessError
from .api import biz_error

router = APIRouter(prefix="/api/resale", tags=["resale-disclosure"])


class AcceptIn(BaseModel):
    rev: str = Field(min_length=1, max_length=16)


class CorrectIn(BaseModel):
    item_id: str = Field(min_length=1, max_length=16)
    rev: str = Field(min_length=1, max_length=16)
    note: str | None = None


class ReviseIn(BaseModel):
    rev: str = Field(min_length=1, max_length=16)
    note: str | None = None


@router.get("/items")
def resale_items(actor: Actor | None = Depends(actor_optional),
                 x_resale_guest: str | None = Header(default=None, alias="X-Resale-Guest")):
    return resale_service.list_items(actor, x_resale_guest)


@router.get("/items/{item_id}")
def resale_item(item_id: str, actor: Actor | None = Depends(actor_optional),
                x_resale_guest: str | None = Header(default=None, alias="X-Resale-Guest")):
    try:
        return resale_service.get_item(item_id, actor, x_resale_guest)
    except BusinessError as e:
        return biz_error(e)


@router.get("/acceptances")
def resale_acceptances(actor: Actor | None = Depends(actor_optional),
                       x_resale_guest: str | None = Header(default=None, alias="X-Resale-Guest")):
    return resale_service.list_acceptances(actor, x_resale_guest)


@router.post("/items/{item_id}/accept")
def resale_accept(item_id: str, body: AcceptIn,
                  actor: Actor | None = Depends(actor_optional),
                  x_resale_guest: str | None = Header(default=None, alias="X-Resale-Guest")):
    try:
        return resale_service.accept(item_id, body.rev, actor, x_resale_guest)
    except BusinessError as e:
        return biz_error(e)


@router.post("/items/{item_id}/revise")
def resale_revise(item_id: str, body: ReviseIn, actor: Actor = Depends(current_actor)):
    # 正式仓检更正业务路径：仓管/管理员（admin 由 Actor.require 放行）
    actor.require("warehouse")
    try:
        return resale_service.correct_version(item_id, body.rev, body.note, actor=actor, source="warehouse")
    except BusinessError as e:
        return biz_error(e)


@router.post("/test/correct")
def resale_test_correct(body: CorrectIn):
    """题目给定的测试接口：模拟仓检消息到达（等价附件 window.correctDisclosure）。

    仅操作再售演练表，不触碰原订单/退款/仓检来源链。
    """
    try:
        return resale_service.correct_version(body.item_id, body.rev, body.note, actor=None, source="test-hook")
    except BusinessError as e:
        return biz_error(e)


@router.post("/test/reset")
def resale_test_reset():
    return resale_service.reset_test_catalog()


@router.get("/photos/{item_id}.png")
def resale_photo(item_id: str):
    """再售照片：按附件同机延迟表可控延迟后返回原始 PNG（不做任何缩略/缩放）。"""
    try:
        path = resale_data.photo_path(item_id)
        delay = resale_data.photo_delay_ms(item_id)
    except FileNotFoundError:
        from fastapi import HTTPException
        raise HTTPException(status_code=404, detail="照片不存在")
    if delay:
        time.sleep(delay / 1000.0)
    return FileResponse(str(path), media_type="image/png",
                        headers={"Cache-Control": "no-store", "X-Photo-Natural": f"{resale_data.BY_ID[item_id]['width']}x{resale_data.BY_ID[item_id]['height']}"})
