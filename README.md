# 网店售后退换货演练平台（React + TypeScript + FastAPI + SQLite）

一个可一键启动的网店售后（退货退款 / 同款同价换货）全流程演练应用，完整落实题目要求的
**库存承诺时点协议**、角色分工、逐件验收、差异复核、按合格件原实付退款、替换真实补发、
支付回执丢失查询、获准调整与逐项对账。承运、库存、款项全部为**本地演练端**，不接真实商店、快递或银行。

- 前端：React 18 + TypeScript + Vite + React Router（中文界面，角色化工作台）
- 后端：FastAPI + Pydantic + 原生 sqlite3（WAL，`BEGIN IMMEDIATE` 写事务保证竞争安全）
- 数据库：SQLite（文件 `data/aftersales.db`，首次启动自动建表并播种）
- 部署：根目录多阶段 `Dockerfile` + `docker-compose.yml`，单容器同时提供 API 与前端构建产物

> 本项目是**全栈应用**（含供用户完成业务操作的前端页面）；FastAPI 仍自带 OpenAPI/Swagger：
> 启动后访问 <http://localhost:8000/docs>。

---

## 1. 核心决策：换货替换件何时形成库存承诺？

题目给出两种商家都认可的承诺时点，并要求「落实一套库存协议，不要求两个库存引擎」。
本平台**选定并实现协议一：`APPROVE_RESERVE_V1` —— 客服批准换货申请的同一数据库事务内，
把同款同规格替换件从可售库存原子转为「预留」**。承诺说明页（`/commitment`）同时用纯计算轨迹
对照协议二（验收入仓后才预留）在题目五日样例下的不同结果，但不实现第二套库存引擎。

精确规则（后端 `backend/app/domain.py`）：

1. 库存按 **SKU（商品型号 + 规格的精确键）** 分三个桶记账：
   `stock_on_hand`（可售在库，含已预留）、`stock_reserved`（换货预留）、`stock_quarantine`（退回合格件隔离保管）；
   `available = on_hand - reserved`。所有变动追加 `stock_ledger`（append-only）。
2. 客服「批准换货」与预留处于**同一事务**：`available ≥ 1` 时生成 `ACTIVE` 预留、`reserved + 1`，
   **库存承诺此刻形成**；`available = 0` 时生成 `WAITING` 预留并进入 FIFO 等待队列，
   页面明确提示「承诺尚未形成」，顾客必须**明确选择继续等补货或改退款**，不假称批准保证现货。
3. **预留 ≠ 出库**。顾客撤销只释放本申请、本具体件名下未消耗的预留（`ACTIVE→RELEASED`）并解锁具体件，
   释放/补货触发等待队列 FIFO 分配（销售等待→出库交付；换货等待→激活预留）。
4. 补发岗真实发货时才同时 `on_hand -1, reserved -1`（`EXCHANGE_OUT`），预留转 `CONSUMED`；
   **已发出的预留不可能再释放回可售**。
5. 同型号不同规格是不同 SKU，库存与预留绝不按型号名混用；一张申请只能含同一精确规格的具体件。
6. **同一具体件任一时刻只能占用一张未结束售后申请**（申请即置 `IN_RMA + current_rma_id`，
   并有跨单重复校验）；并发争用由 SQLite 写锁 + 读-改-写守卫保证「两人争最后件只许一人取得有效占用」。

题目五日样例在本协议下的真实演算结果（剧本 `canonical-five-days`，13 项断言全过）：

| 时间 | 动作 | 本协议演算结果 |
| --- | --- | --- |
| 第0日 | A/B 获准换货 | 各预留 1 件，`reserved=2, available=0`，承诺形成 |
| 第1日 | C/D 依序各买1件 | 无现货，进入销售等待队列 |
| 第2日 | B 未寄并撤销 | 仅释放 B 自己的预留 → FIFO 分给 C，C 当日交付 |
| 第3日 | A 退物验收合格 | A 的预留早已有效 → 当日真实补发并妥投；A 原物入隔离桶 |
| 第5日 | 补货 2 件到仓 | D 按队列取得 1 件；最终 `on_hand=1, reserved=0, quarantine=1` |

协议二的对照（C/D 第1日买走两件、A 第3日无替换件只能等第5日或明确改退款）由
`GET /api/drill/whatif/protocol-b` 纯函数生成、在承诺说明页与演练中心展示，**不写库**。

---

## 2. 页面与交付物地图

| 题目要求的页面 | 路由 | 说明 |
| --- | --- | --- |
| 顾客申请与承诺说明 | `/apply`、`/commitment` | 选订单→勾选具体件→退货退款/同款换货；未知交付日期强制补证；两种承诺时点对照 |
| 客服处理 | `/cs` | 资格/30日期限/规格/补证核验，批准（同事务预留）/驳回/要求补证 |
| 仓检差异 | `/warehouse` | 包裹到场登记、逐件验收（合格/错物/少件/损坏）、差异由**非原经办**复核 |
| 替换库存与真实补发 | `/dispatch` | 三桶库存、台账、等待队列、补货分配、补发发货、承运妥投、末件竞争、对账 |
| 退款及未完事项 | `/finance`、`/pending` | 退款发起/回执丢失按号查询/幂等；资金调整审批付款；九类待办聚合 |
| 我的售后与详情 | `/my-rmas`、`/rma/:id` | 时间线、预留状态、运单、退款、按角色开放的全部操作 |
| 演练中心 | `/drill` | 10 个可重复运行的剧本，含轨迹与逐项断言 |
| 登录 | `/login` | 9 个测试账号一键填充登录 |
| **退回件再售披露（169-4）** | **`/resale`**（未登录冷开 `/` 自动落地此页） | T1–T4 四件「已结清且归商家」退回件：检查结论/操作入口优先、图片预留固有尺寸使两视口 CLS≤0.08、完整图按原像素（T2=220×520）缩放核对、卡片按件号+版次识别、`correctDisclosure('T2','R3')` 更正后旧确认退回重认、已承认披露按原件版本归档回看；免登录可浏览（游客身份） |

每个售后单详情页（`/rma/:id`，组件 `src/components/RmaPanel.tsx`）按登录角色内联开放
补证、批准、交寄、到场、验收、复核、撤销、等待/改退款选择、退款发起与查询、调整申请、
补发与妥投等全部操作，并展示 append-only 事件时间线。

### 演练剧本（`backend/app/scenarios.py`，均调用与 HTTP 相同的领域服务）

| 剧本 key | 对应题目演示点 | 断言 |
| --- | --- | --- |
| `canonical-five-days` | 五日样例（批准即预留协议完整演算） | 13 |
| `short-pack` | **拆包少件**：两件各实付50、合格退1件只退50；原经办不能自审 | 6 |
| `wrong-extra` | **错物/多塞一件独立核查**，不按整单退款、不混规格库存 | 4 |
| `duplicate-unit` | **跨申请重复退同一具体件**被 `UNIT_OCCUPIED` 拦截，撤销后恢复 | 5 |
| `cancel-race` | **撤销与收货同刻**：8 轮真实线程竞争，唯一生效且账目一致 | 9 |
| `last-unit-race` | **旧库存页抢末件**：并发购买仅一人出库，另一人排队 | 4 |
| `payment-lost` | **支付回执丢失**：UNKNOWN→按原退款号查询→幂等唯一钱账 | 6 |
| `miscount-stock` | **换货后原物被误计销售库存**：错误更正 422 拦截，RESHELF 获批后才转可售 | 6 |
| `post-exchange-adjust` | **换货已发后又请求退钱**：直接退款被拒，走获准调整单独付款、不双履约 | 6 |
| `stockout-choice` | 无库存时顾客**明确选择继续等补货 / 改退款**两条路径 | 7 |

---

## 3. 技术栈与目录

```
/workspace/169
├── Dockerfile                 # 多阶段：node 构建前端 → python:3.12-slim 运行
├── docker-compose.yml         # 一键启动，SQLite 数据卷持久化
├── .dockerignore
├── README.md
├── data/                      # 运行时 SQLite（首次启动自动生成，已 gitignore）
├── backend/
│   ├── requirements.txt
│   ├── pytest.ini
│   ├── scripts/verify_e2e.py  # 对运行中服务的 42 项 HTTP 端到端验证
│   ├── tests/                 # 13 个 pytest（剧本断言 + 领域不变量 + HTTP 流程）
│   └── app/
│       ├── main.py            # FastAPI、CORS、SPA 托管与深链接回退
│       ├── db.py              # SQLite schema、事务、种子数据、密码哈希
│       ├── auth.py            # HMAC 令牌与角色依赖
│       ├── domain.py          # 全部领域服务/状态机/库存台账/退款/调整/对账
│       ├── scenarios.py       # 10 个演练剧本与协议二纯算对照
│       └── routers/api.py     # 全部 /api 路由
└── frontend/
    ├── package.json / vite.config.ts / tsconfig.json
    └── src/
        ├── api.ts             # 类型化 API 客户端、金额/状态字典
        ├── auth.tsx           # 登录态 Context
        ├── App.tsx            # 路由与角色化导航
        ├── styles.css
        ├── components/        # ui.tsx、RmaPanel.tsx、ScenarioView.tsx
        └── pages/             # Login/Shop/Apply/Commitment/MyRmas/RmaDetail
                               # CsWorkspace/Warehouse/Finance/Dispatch/Drill/Pending
```

金额一律以**整数分**存储与计算（前端显示元）；订单行快照保存商品规格、整数分实付单价、
已交付量与原付款人；售后退款始终回到订单 `payer_user_id`。

---

## 4. 本地启动

> 容器内已预装运行时：Python 3.12.10（`/opt/python-3.12/bin/python3`）、Node 22.14 / npm 10.9
> （`/opt/node-22/bin/node`、`/opt/node-22/bin/npm`）。下列命令在本工作区已实际执行通过。

### 方式 A：Docker Compose 一键启动（推荐交付方式）

```bash
cd /workspace/169
docker compose up --build
# 打开 http://localhost:8000 （前端与 API 同源；Swagger 在 /docs）
# 数据持久化在命名卷 aftersales-data（容器内 /app/data/aftersales.db）
docker compose logs -f
docker compose down          # 停止；加 -v 同时删除数据卷
```

Dockerfile 内 pip 使用清华镜像、npm 使用 npmmirror（均带官方源回退）。
当前验证容器内无 Docker 守护进程，故镜像构建未在本环境执行；应用本身已用下述本机方式完整验证。

### 方式 B：本机单进程（后端托管已构建的前端）

```bash
# 1) 后端依赖（工作区已创建 backend/.venv 并安装好依赖）
cd /workspace/169/backend
/opt/python-3.12/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements.txt \
  -i https://pypi.tuna.tsinghua.edu.cn/simple

# 2) 前端构建（依赖已安装在 frontend/node_modules）
cd /workspace/169/frontend
/opt/node-22/bin/npm install --registry=https://registry.npmmirror.com
./node_modules/.bin/npm run build        # 产物 frontend/dist

# 3) 启动后端（会自动托管 frontend/dist，并把 /cs 等深链接回退到 index.html）
cd /workspace/169/backend
.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000
```

打开 <http://localhost:8000>。删除 `data/aftersales.db*` 后重启即恢复初始种子。

### 方式 C：前后端开发模式（热更新）

```bash
# 终端 1：后端
cd /workspace/169/backend && .venv/bin/uvicorn app.main:app --reload --port 8000

# 终端 2：前端（Vite 5173，/api 代理到 127.0.0.1:8000）
cd /workspace/169/frontend && /opt/node-22/bin/npm run dev
# 打开 http://localhost:5173
```

### 重置演示数据

- 界面：用 `admin` 登录 → 调用 `POST /api/admin/reset`（管理员工具，或在演练页重新运行剧本，剧本按 tag 自清重跑）。
- 命令行：`rm -f /workspace/169/data/aftersales.db*` 后重启后端。

---

## 5. 测试账号（密码均为 `demo123`）

登录页提供一键填充按钮；也可直接在登录表单输入。

| 账号 | 姓名 | 角色 | 用途 |
| --- | --- | --- | --- |
| `lin` | 林晓 | 顾客 | 主顾客：订单含 14/25 天内交付、45 天超 30 日期限、**交付日期未知需补证**等样例；原付款人 |
| `he` | 何雨 | 顾客 | 第二位顾客 |
| `cs01` | 陈静 | 客服 | 核资格、批准换货（形成预留）、要求补证、调整审批 |
| `wh01` | 王仓 | 仓管 | 到场登记、逐件验收（差异原经办） |
| `wh02` | 李复核 | 仓管 | **仓检争议非原经办复核**（wh01 不能自审，后端 403） |
| `fin01` | 钱进 | 财务 | 退款发起 / 按原退款号查询 / 调整付款 |
| `dp01` | 赵发 | 补发岗 | 替换件真实出库发货、模拟妥投 |
| `buyer` | 买家小周 | 顾客 | **169-4 再售披露页买家**：对 T1–T4 按仓检版次确认、R2→R3 更正后重新确认与按版本归档回看（披露页免登录也可以游客身份操作） |
| `admin` | 管理员 | admin | 全部权限（仍受职责分离业务校验约束）、补货、重置、运行演练 |

建议体验路径：`admin` 登录 → 演练中心「一键运行全部剧本」查看 10 个剧本轨迹与断言；
或用 `lin` 登录 → 商城/订单对 `O-SEED-001`（两件耳机）发起申请，再依次切换
`cs01 → wh01/wh02 → dp01 → fin01` 完成协作闭环。

---

## 6. 验证方式与已实际执行的结果

以下验证均在本工作区真实执行（2026-12-07），结论只记录实际输出：

1. **后端单元/集成测试**：`cd backend && .venv/bin/python -m pytest tests/`
   → `13 passed`。覆盖：10 个剧本全部内置断言、同一具体件唯一占用、部分合格只退 5000 分、
   争议复核非原经办 403、回执丢失幂等、末件并发唯一胜者、撤销/验收 6 轮竞争恒一致、
   全剧本运行后 `reconcile()` 全平衡、FastAPI TestClient 的登录鉴权与三条 HTTP 流程。
2. **剧本演算**：直接调用 `scenarios.run_all()` → 10/10 剧本 `ok=True`，
   断言合计 **66/66 通过**（13+6+4+5+9+4+6+6+6+7）；含 8 轮撤销/收货真实线程竞争与末件双线程竞争。
3. **真实 HTTP 端到端**：启动 `uvicorn app.main:app --port 8000` 后运行
   `.venv/bin/python scripts/verify_e2e.py` → **`VERIFY_OK`，43 项检查全部 PASS**：
   健康检查、`/` 与 `/drill`、`/cs` 深链接 SPA 回退、构建 JS 资源、8 个账号登录角色、
   错误密码/无令牌 401、`run-all` 十剧本、五日样例最终状态、lin 对未知交付订单补证申请的
   完整角色协作流程（400 PROOF_REQUIRED → 申请 → 客服 403 越权 → 批准预留 → 交寄 → 到场 →
   验收 READY → 补发 → 妥投 COMPLETED/CONSUMED）、全局对账通过。
4. **前端类型与构建**：`cd frontend && ./node_modules/.bin/tsc --noEmit` → 退出码 0；
   `./node_modules/.bin/vite build` → 成功（`dist/index.html` + CSS 14.4KB + JS 248KB，51 模块）。
5. **前端路由渲染冒烟**：用 jsdom + `react-dom/server` 对 12 条路由（含 `/rma/:id`）
   做 `renderToString` 初始渲染 → 全部 `RENDER_OK`，无组件级异常（冒烟脚本为临时文件，已删除）。
6. **手工/页面验证建议**：启动后按第 5 节路径点击；演练中心每个剧本可展开完整轨迹与断言；
   `/dispatch` 的「运行钱物对账」可查看逐项平衡；`/drill` 的「一键运行全部剧本」可重复执行（按 tag 自清）。

> 说明：本容器内没有 Docker 守护进程/`docker` CLI，因此未实际执行 `docker compose build`；
> Dockerfile/compose 按标准多阶段与 Compose 规范编写，应用已用等价的本机运行时（同一 Python/Node 版本体系）
> 完成上述全部验证。

---

## 7. 关键业务与合规规则（与题目逐条对应）

- **订单快照**：商品规格、整数分实付单价、已交付量、原付款人；无优惠券、无运费争议。
- **30 日售后期限**为虚构商家规则，按服务端/剧本时间与订单 `delivered_at` 计算；
  **交付日期未知时必须补证**（`proof_text`），申请与客服批准两处强制，绝不改用下单日。
- **交寄、包裹到场、逐件验收合格/不符分别记录**（`shipments` + `rma_events` + `rma_items`）；
  客服动作不产生实收效果。
- **退款**：仅对 `refund_eligible=1` 的合格件按 `unit_price_fen` 汇总，退到 `order.payer_user_id`；
  两件各 50 元、退 1 件合格只退 50 元；少件/错物/多塞件独立核查，不按整单退款、不给额外物退款。
- **支付未知**：退款置 `UNKNOWN`，禁止再次发起（`PAY_UNKNOWN_QUERY`），只能按原退款号查询
  本地网关交易；查询成功幂等补记唯一钱账（`money_ledger.idempotency_key` 唯一）。
- **仓检争议**：`review_cases` 记录原经办，复核人等于原经办时后端 403 `REVIEWER_CONFLICT`。
- **真实钱物只能经获准调整**：`adjustments` 有 PROPOSED→APPROVED→EXECUTED 流程；
  库存更正不得把隔离桶退件直接转入可售（执行层 422），再上架必须走 `RESHELF`；
  换货已发后的退款走 `MONEY_ADJUST` 独立退款单（`idempotency_key=ADJUST:{id}`），不双履约；
  所有历史通过事件/台账追加，不覆写。
- **对账** `GET /api/ops/reconcile`：库存桶与台账重算一致、ACTIVE 预留合计=reserved、
  具体件无跨单重复占用、退款金额=合格件原实付、成功退款钱账唯一、换货出库=CONSUMED 预留、
  等待队列与预留/订单状态一致等。
- 全部操作有角色令牌鉴权（`Authorization: Bearer <token>`），前端按角色显示操作，后端强制角色与职责规则。

## 8. API 速览（完整文档见 `/docs`）

- 认证：`POST /api/auth/login`、`GET /api/auth/me`、`GET /api/meta/demo-accounts`、`GET /api/meta/protocol`
- 商城/订单：`GET /api/catalog/skus`、`POST /api/shop/orders`、`GET /api/orders`
- 售后：`POST /api/rmas`、`GET /api/rmas`、`GET /api/rmas/{id}`、`POST /api/rmas/{id}/proof|cancel|decision|request-refund|return-handover|cs-decision|cs-proof-request|inspect|ship-replacement|money-adjustment`
- 复核/承运：`POST /api/reviews/{caseId}/decide`、`POST /api/sim/return-shipments/{id}/arrive`、`POST /api/sim/shipments/{id}/deliver`
- 财务/调整：`GET /api/finance/refunds`、`POST /api/finance/refunds/{id}/submit|query`、`GET/POST /api/adjustments`、`POST /api/adjustments/{id}/review|execute`
- 运营：`GET /api/ops/inventory|ledger|waitlist|reconcile`、`POST /api/ops/restock|inventory-adjustments`、`GET /api/workbench`、`POST /api/admin/reset`
- 演练：`GET /api/drill/scenarios|runs|whatif/protocol-b`、`POST /api/drill/run/{key}|run-all`
- 再售披露（169-4）：`GET /api/resale/items`、`GET /api/resale/acceptances`、`POST /api/resale/items/{id}/accept`、`POST /api/resale/items/{id}/revise`、`POST /api/resale/test/correct`、`POST /api/resale/test/reset`、`GET /api/resale/photos/{id}.png`（兼容别名 `/photo/{id}.png`）

---

## 9. 退回件再售披露页（题目 169-4 迭代，本次修复）

### 9.1 业务与数据口径

- 页面路由 **`/resale`**（`frontend/src/pages/Resale.tsx`），公开可浏览；未登录冷开根路径 `/`
  会自动落地该页；登录页与顶部导航「再售披露」均有入口。容器启动后直接访问
  <http://localhost:8000/resale>（或 <http://localhost:8000/>）。
- 只收录原售后中**已结清（退款 SUCCESS 到原付款人）且退款后归商家**的四件退回件
  T1–T4（附件四样品：T1/R7 盒盖旧痕 460×340、**T2/R2 底角磨损 220×520 狭长侧面**、
  T3/R4 吸盘缺一件 580×260 横向全景、T4/R1 外壳完好 420×280）。每件在核心表中都有完整来源链：
  专属再售 SKU（`products.kind='RESALE'`）→ 原订单 `O-RS-Tn` → 退货退款单 `RMA-RS-Tn`（COMPLETED、
  逐件仓检 PASSED）→ 退件运单/事件时间线 → 退款 `RF-RS-Tn`（SUCCESS + 钱账）→
  `ADJ-RS-Tn` RESHELF 已执行（隔离桶→可售）；来源号在卡片、灯箱与归档中可见。
- 卡片以 **件号 + 检查版次** 识别。买家只能确认服务端当前版次；`correctDisclosure('T2','R3')`
  （页面暴露为 `window.correctDisclosure`，后端 `POST /api/resale/test/correct`）模拟仓检更正后，
  T2 卡片回到「版次已更正·需重认」，旧版 R2 确认经服务端 409 `VERSION_CHANGED` 拦截；
  R2/R3 承认均以不可变快照存入 `resale_acceptances`，在「回看已确认披露」中按
  **原件 + 版本**打开对应完整图与结论。测试账号 `buyer / demo123`；游客以浏览器稳定 ID 操作。

### 9.2 布局稳定与原尺寸完整图（修复要点）

- 根因（附件冻结产物 `dist/browse-*.js`）：`configure=(img,w,h)=>{}` 为空，图片未预留尺寸，
  晚到照片按固有比例撑高卡片，把位于图片下方的结论与按钮推走。
- 修复：列表照片使用**与固有比例无关的固定预留盒**（72/88px，`object-fit:contain`，
  `<img>` 带原始 width/height），文字行与骨架同高，卡片恒定 115px；信息顺序为
  件号/版次/状态 → 检查结论 → 来源 → 「查看完整图 / 确认披露」入口。
  不删除商品、不隐藏图片、不延迟按钮。
- 完整图灯箱（原生 `<dialog id="detail">`）按原始像素 1:1 渲染（T2 实测渲染 220×520），
  支持 50%–400% 缩放、原尺寸复位、放大后拖拽/滚动核对边角。
- 照片默认按附件 `lab.json` 的同机延迟提供（T1 400 / T2 700 / T3 1000 / T4 1300ms，
  `Cache-Control: no-store`）；可用环境变量 `RESALE_PHOTO_DELAY=0` 关闭或
  `RESALE_PHOTO_DELAY_MS='{"T2":0}'` 覆盖。

### 9.3 验证方式与实际结论（2026-12-08 本工作区真实执行）

完整实机轨迹、数字与截图见 **[`verify/VERIFICATION.md`](verify/VERIFICATION.md)**，
机器可读结果 `verify/output/report.json`、日志 `verify/output/run-all.log`、截图 `verify/output/shots/`。

- 实机工具：`verify/resale_verify.cjs`（Playwright 1.65 + 镜像 Chromium 131 headless_shell），
  在文档起点注入 LayoutShift 观察器，仅统计 `hadRecentInput=false` 累计值；50ms 采样四卡矩形轨迹。
  运行（本批次工作区为 `/workspace/169-feature-4`，即第 4 节命令中的 `/workspace/169`）：

  ```bash
  # 先按第 4 节方式构建前端并启动 backend（uvicorn :8000，自动托管 frontend/dist）
  cd /workspace/169-feature-4
  NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node verify/resale_verify.cjs all \
    --app http://127.0.0.1:8000 \
    --baseline http://127.0.0.1:<lab.py 端口> --out verify/output
  NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node verify/root_entry_check.cjs http://127.0.0.1:8000
  ```

  基线对照可用附件：`cd /tmp/fixture && /opt/python-3.12/bin/python3 lab.py dist`。
- **实际结果（36/36 断言通过，探针退出码 0）**：

  | 场景 | 390×844 CLS | 1024×844 CLS | 首屏可操作件数 | 四卡照片前后位移 | T2 灯箱 |
  | --- | --- | --- | --- | --- | --- |
  | 附件冻结基线（缺陷复现） | 0.16832（4 次偏移） | 0.225719（2 次） | 4/4（但被推位，T4 底 759）/ **1/4** | 窄屏 T3/T4 +378px；宽屏 T3/T4 +1127px、T2 按钮到 y1268 | 恰好 220×520 但无缩放 |
  | 修复后 R2 冷开 | **0.000044** | **0.000013** | **4/4、4/4** | 全部 **0px**，卡高恒 115 | **220×520 原尺寸**，放大 ×1.25→275×650 |
  | R3 更正后冷开复验 | **0.000044** | **0.000013** | 4/4、4/4 | 全部 0px | 归档 R2/R3 均 220×520 |

  两视口 CLS 均远低于 **0.08** 阈值；照片未返回时记录的四卡位置与回来稳定后逐像素一致；
  原件入口 `button[data-check="T2"]` 实际打开 T2 的 **220×520** 完整图（自然尺寸=渲染尺寸，
  字节 SHA-256 与附件一致）。
- 版次流程（buyer 登录）实测：R2 确认 → 服务端留存 T2/R2 快照（含 O-RS-T2/RF-RS-T2/WI-RS-T2）
  → `correctDisclosure('T2','R3')` → 卡片转「需重新确认」+ 横幅 → 旧 R2 确认被 409
  `VERSION_CHANGED` 拒绝 → R3 重新确认成功 → 归档同时保留 R2/R3 → R2 归档灯箱显示
  「检查结论 底角磨损 / 版次 R2 / 220×520」，R3 灯箱显示更正说明。页面稳定与披露有效同时成立。
- 回归：`pytest tests/` → **18 passed**（原 13 + 新增 `tests/test_resale.py` 5）；
  `scripts/verify_e2e.py` → **VERIFY_OK**（含全局对账）；`tsc --noEmit` 与 `vite build` 通过。
- 部署：`docker compose up --build` 一键启动（容器内无 docker CLI 的验证环境未实际构建镜像，
  已用同一 Python/Node 运行时的本机等价方式完成上述全部验证；新照片随 `backend/app` 进入镜像）。
