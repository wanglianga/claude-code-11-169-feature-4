# 169-4 退回件再售披露页 · 实机轨迹与验证报告

本文件记录题目「退回件重新上架后照片晚到把 T2 确认区与按钮推离原位」的**基线实机轨迹**、
父项目（React + FastAPI）修复方案，以及在 **390×844 窄屏 / 1024×844 宽屏** 下用真实
Chromium 做的 Layout Shift 测量、原尺寸完整图核对与 R2→R3 版次更正复验。

所有数字均来自 `verify/resale_verify.cjs` 对运行中服务的真实浏览器执行，
原始结构化结果见 `verify/output/report.json`，控制台摘要见 `verify/output/run-all.log`，
轨迹截图见 `verify/output/shots/`。

## 1. 验证环境与测量方法

- 浏览器：Playwright 1.65.1（全局）驱动镜像内 `chromium_headless_shell-1148`（Chromium 131.0.6778.33），
  `--no-sandbox`，`deviceScaleFactor=1`，视口严格为 `390×844` 与 `1024×844`。
- 图片延迟：与附件 `dist/lab.json` 完全相同的同机延迟 T1=400 / T2=700 / T3=1000 / T4=1300 ms。
  基线由附件 `lab.py` 托管冻结产物（`http://127.0.0.1:41675/`，窄屏 `/`、宽屏 `/desk.html`）；
  修复后由父项目后端 `/api/resale/photos/Tn.png`（及兼容别名 `/photo/Tn.png`）按同一延迟表返回原始 PNG。
- CLS 统计：每个新上下文通过 `addInitScript` 在文档起点注入
  `PerformanceObserver({type:'layout-shift', buffered:true})`，**只累加 `hadRecentInput === false`**
  的 `value`（即无近期用户输入的累计偏移，与题目要求一致）。测量窗口从导航开始，
  到四张卡片图片全部 `complete && naturalWidth>0` 后再静置 1.4s + 双 rAF + 200ms 截止。
- 卡片轨迹：注入 50ms 间隔采样器，记录每张 `article` 的 `getBoundingClientRect()` 与图片状态
  （`complete/naturalWidth/naturalHeight`），并在卡片首次出现时记录 `born` 矩形；
  探针另在四张卡片刚出现时立即抓取一次 `earlyRectsBeforePhotos`（此时照片均未返回）。
- 「首屏可直接操作件数」：照片稳定后统计每个 `button[data-accept]` / `button[data-check]`
  的矩形满足 `top >= -0.5 && bottom <= innerHeight + 0.5 && width>0 && height>0`。

复现命令见第 6 节。

## 2. 基线：附件冻结产物为什么会把按钮推走

附件冻结页 `dist/browse-mobile.js`（与 `browse-desk.js` 同哈希）中：

```js
const configure=(img,width,height)=>{};   // 空函数：没有给 <img> 设置任何尺寸/比例预留
...
card.innerHTML='<h2>'+id+'</h2><figure><img alt="'+note+'"></figure><p>'+note+' · '+rev+'</p>'
 +'<button data-check=...>查看完整图</button> <button data-accept=...>确认披露</button>';
image.src='/photo/'+id+'.png';            // CSS: figure img{width:100%;object-fit:contain}
```

卡片内顺序是 **标题 → 照片 → 结论/版次 → 两个按钮**；图片只有 `width:100%` 而没有高度/
`aspect-ratio`/`width+height` 属性预留。照片请求在 400~1300ms 后陆续到达，浏览器按各图固有比例
把 `<img>` 撑到列宽对应的高度，于是同卡片下方的结论与按钮、以及网格下一行卡片被整体下推。

### 2.1 390×844 窄屏（两列网格，列宽 178px）

卡片在 t≈50ms 首现时四张卡高度均只有 **101px**（空图位为 0 高）：
T1/T2 位于第一行 `top=71.47`，T3/T4 位于第二行 `top=182.47`。

| 件 | 照片完成时刻 | 照片固有尺寸 | 稳定后卡片高 | 卡片 top 变化 | 说明 |
| --- | --- | --- | --- | --- | --- |
| T1 | ~452ms | 460×340 | 101 → 219 | 71.47 → 71.47（Δ0） | 第一行左，自身变高 |
| T2 | ~750ms | **220×520 狭长侧面** | 101 → **479** | 71.47 → 71.47（Δ0） | 列宽 178 下图高 ≈ 392px；其「确认披露」按钮从首现约 y≈150 被推到 **y=518.6~541.6** |
| T3 | ~1051ms | 580×260 横向全景 | 101 → 173 | 182.47 → **560.64（Δ+378.17）** | 被第一行（T2 巨高）整体下推 |
| T4 | ~1351ms | 420×280 | 101 → 208 | 182.47 → **560.64（Δ+378.17）** | 同上 |

Layout Shift 事件与照片到达一一对应（`report.json -> phases.baselineMobile.shifts`）：

| 时刻 | CLS 增量 | 主要位移节点 |
| --- | --- | --- |
| 421.6ms（T1） | 0.03516 | `p` y=229.7、按钮 y=258.7 / y=401.7 |
| 721.6ms（T2） | **0.12207** | `p` y=489.6、T2 按钮 y=518.6、T3/T4 按钮 y=661.6 |
| 1022.1ms（T3） | 0.00428 | 下方段落/按钮 |
| 1321.3ms（T4） | 0.00682 | 下方段落/按钮 |

**累计 CLS = 0.16832（> 0.08 阈值 2.1 倍）**。稳定后四个确认按钮虽都还落在 844 视口内
（T4 按钮 bottom=759.3），但相对照片未返回时的位置最多移动了 **378px**，T2 自己的确认区
移动约 370px——正是题面「买家在手机上看到 T2 的确认区，后到的照片把下方商品及其按钮推离原来的位置」。
截图：`shots/shot-list-baseline-390.png`（T2 长条图把其结论/按钮压到屏幕中部，T3/T4 被推到 y≈560 以下）。

### 2.2 1024×844 宽屏（两列网格，列宽 495px）

同一套 CSS 在宽屏下列宽更大，狭长 T2 的放大效应更严重：

| 件 | 照片完成 | 稳定后卡片高 | top 变化 |
| --- | --- | --- | --- |
| T1 | ~451ms | 454 | 71.47 → 71.47（Δ0） |
| T2 | ~750ms | **1228**（图高约 1170px） | 71.47 → 71.47（Δ0）；其确认按钮最终在 **y=1267.9~1290.9，远超 844 折行** |
| T3 | ~1050ms | 315 | 182.47 → **1309.92（Δ+1127.45）** |
| T4 | ~1350ms | 419 | 182.47 → **1309.92（Δ+1127.45）** |

CLS 仅 2 个主事件：T1 到达 423.8ms 增量 **0.09205**；T2 到达 724ms 增量 **0.13367**
（位移源 `p` y=1238.9、按钮 y=1267.9 / y=1410.9）。**累计 CLS = 0.225719**。
照片稳定后首屏（844 高）内**只有 T1 的确认按钮可直接操作（1/4）**，T2/T3/T4 按钮全部在折行之下
（`operable.accept` 中 `inFirstScreen=false`）。截图：`shots/shot-list-baseline-1024.png`
（右列 T2 青蓝长条一直延伸出视口底部，结论与按钮不可见；左列 T1 按钮在 y≈493）。
这复现了题面「柜台宽屏也可以重现」。

> 附注：基线灯箱因 T2 固有 220×520 小于 `max-width:75vw;max-height:70vh`（591px）约束，
> 在这两个视口下恰好按自然尺寸显示；但灯箱无缩放/滚动/拖拽，且 T3 等大图会被 `max-width`
> 缩成缩略效果，列表布局偏移这一主缺陷未被解决。

## 3. 修复实现（随父项目交付的 `/resale` 页面）

### 3.1 后端：只使用已结清且归商家的退回件，来源链完整保留

- 新增 `backend/app/resale_data.py`：T1–T4 与附件逐字一致（件号、初始版次 R7/R2/R4/R1、
  结论、原图 460×340 / **220×520** / 580×260 / 420×280、主题色、400/700/1000/1300ms 延迟表、
  T2→R3 更正文案）；四张 PNG 原样复制到 `backend/app/resale_assets/photos/`，SHA-256 与
  附件清单逐一匹配。
- 新增 `backend/app/resale_seed.py`：为每件样品在**既有核心表**落一条对账自洽的历史链路——
  专属再售 SKU（`products.kind='RESALE'`，不进全新商品商城）→ 原订单 `O-RS-Tn`（lin/he 为
  原付款人）→ 订单行/具体件 → 退货退款单 `RMA-RS-Tn`（`COMPLETED`）+ `rma_items` 验收 PASSED
  （仓检结论/版次/照片写入 `inspect_note`，验收人 wh01）+ 退件运单与 append-only 事件 →
  退款 `RF-RS-Tn` `SUCCESS` + `money_ledger` 出账 + 网关交易（按原实付退给原付款人）→
  `ADJ-RS-Tn` RESHELF 调整 `EXECUTED`（隔离桶 −1 → 可售 +1，退回件归商家再上架），
  库存台账四笔流向逐笔余额一致。
- 新增三张表：`resale_items`（当前参考版次 + 来源指针 + 原图尺寸）、`resale_versions`
  （版次历史，更正只追加）、`resale_acceptances`（买家对「件号+版次」的不可变承认快照，
  含结论/说明/照片尺寸/订单/退款/仓检号）。
- 新增 `backend/app/resale_service.py` 与 `backend/app/routers/resale.py`：
  `GET /api/resale/items`、`GET /api/resale/acceptances`、`POST /items/{id}/accept`
  （**服务端强制 `rev === current_rev`，旧版返回 409 `VERSION_CHANGED`**）、
  `POST /test/correct`（题目测试接口 `correctDisclosure('T2','R3')` 的 HTTP 实现）、
  `POST /test/reset`（复验复位）、仓管角色 `POST /items/{id}/revise`、
  带同机延迟的 `GET /api/resale/photos/{id}.png` 与附件契约别名 `GET /photo/{id}.png`。
  浏览/确认对游客开放（`X-Resale-Guest` 稳定身份），登录买家（新增演示账号 **buyer / demo123**，
  买家小周）则记在用户身份下；前端 API 客户端自动携带令牌与游客头。
- 种子链路通过 `domain.reconcile()` 全部 31 项检查；新增 `backend/tests/test_resale.py` 5 个测试。

### 3.2 前端：先结论与入口、固定预留版式、原尺寸完整图、版次状态机

新增 `frontend/src/pages/Resale.tsx`（路由 `/resale`，公开、不经过登录 Shell 守卫；
未登录访问根 `/` 由 Shell 重定向到 `/resale`；登录页与主导航「再售披露」均有入口），
样式追加在 `frontend/src/styles.css` 的 `.rs-*` 段。

消除 CLS 的关键措施（对应基线根因）：

1. **照片位是与固有比例无关的固定盒子**：列表缩略位固定 `72×72`（≥1024px 为 `88×88`），
   `<img>` 同时带 `width/height` 原始属性与 CSS `width:100%;height:100%;object-fit:contain`；
   无论 T2 狭长还是 T3 全景，图片到达只在预留盒内解码，盒子与卡片高度恒为 115px。
2. **文字行高固定**：件号行 22px、结论行 20px（单行省略，完整结论在灯箱）、来源行 15px、
   操作行 28px；加载骨架使用**同一批行容器与同尺寸占位块**，骨架→真实数据几何完全一致。
3. **信息顺序按题面调整**：卡片顶部即「件号 + 版次徽章 + 状态标签」，紧接着检查结论、
   一行来源（原订单/退款已结清/仓检号，`title` 与灯箱内有全量），然后是
   「查看完整图」「确认披露 · Rn」两个可操作入口；照片缩略位在卡片右侧。
   没有用删除商品、隐藏图片或延迟按钮来换取稳定。
4. **完整图灯箱不以缩略代替**：原生 `<dialog id="detail">` 内图片按服务端原始像素以
   1:1 内联尺寸渲染（T2 即 `width:220px;height:520px`），提供 50%–400% 缩放（按钮/键盘 +/−）、
   「原尺寸 100%」复位、放大后拖拽与滚动，深色滚动区便于核对边角；灯箱头部显示版次与
   「原图 W×H · 百分比 · 原始像素渲染」，底部展示仓检说明、检查结论快照与可折叠来源
   （原订单/退款/仓检/售后单/归属）。
5. **版次更正闭环**：`window.correctDisclosure(id, rev)` 调用后端更正接口并重新拉取目录；
   当买家最近承认的版次 ≠ 服务当前版次时，卡片 `data-state="stale"`、徽章变新版次、
   状态标签「版次已更正·需重认」、确认按钮变为琥珀色「重新确认 · R3」，页面顶部出现
   `[data-revision-banner]` 横幅；旧 R2 承认作为不可变快照留在归档，
   「回看已确认披露」(`#history` → `#archive`) 中每条记录可经
   `button[data-archive-view="T2|R2"]` 按**原件+版本**打开对应完整图与结论。
6. 保留附件脚本契约钩子：`#list`、`article[data-item][data-rev][data-state]`、
   `button[data-check="Tn"]`、`button[data-accept="Tn"]`、`#detail`、`#history`、`#archive`、
   `#result` 与全局 `window.correctDisclosure`。

## 4. 修复后复验结果（同一套图片、同一延迟、同一探针）

`node verify/resale_verify.cjs all --app http://127.0.0.1:8000 --baseline http://127.0.0.1:41675`
→ **总体检查 36/36 通过，进程退出码 0**（`verify/output/report.json` 的 `allPassed=true`）。

### 4.1 CLS 与卡片位置（冷开，导航→最后一张图稳定，无近期输入）

| 视口 | 页面/状态 | 累计 CLS | 阈值 0.08 | 首屏可直接确认/查看件数 | 四张卡照片前后 top 位移 |
| --- | --- | --- | --- | --- | --- |
| 390×844 | 修复 /resale，初始 T2=R2 | **0.000044** | 通过（余量约 1800 倍） | **4/4 / 4/4** | T1–T4 全部 **Δ0px**，卡高恒 115px |
| 1024×844 | 修复 /resale，初始 T2=R2 | **0.000013** | 通过 | **4/4 / 4/4** | T1–T4 全部 **Δ0px** |
| 390×844 | R3 更正后冷开 | **0.000044** | 通过 | 4/4 | 全部 Δ0px |
| 1024×844 | R3 更正后冷开 | **0.000013** | 通过 | 4/4 | 全部 Δ0px |

作为对照，基线冻结页同两视口为 **0.16832 / 0.225719**，且宽屏首屏仅 1/4 可操作。
修复后残留的 1 条 layout-shift 记录量级为 1e-5（骨架/数据挂载的亚像素舍入），
卡片级 50ms 轨迹采样的 `maxFrameDeltaPx=0`。

照片未返回时的四卡位置（探针 `born`/`beforePhotos`，图片 `imgComplete=null,naturalWidth=0`）
与照片回来稳定后的矩形完全一致，例如 390 窄屏：T1 `top=267.31 h=115`、T2 `390.31`、
T3 `513.31`、T4 `636.31`（间距 123px = 卡高 115 + 网格 gap 8），稳定后逐字相同。
最终窄屏截图 `shots/shot-list-fixed-r2-390.png` 中四张卡的确认/查看按钮全部在 844 首屏内
（T4 确认按钮 bottom=722.4）。

### 4.2 T2 原件入口打开 220×520 完整图

在修复页点击 T2 卡片的「查看完整图」（`button[data-check="T2"]`，即原件入口），
灯箱内图片实测：

- `naturalWidth×naturalHeight = 220×520`（与附件 T2.png 一致，后端响应头
  `X-Photo-Natural: 220x520`，字节 SHA-256 与附件匹配）；
- 100% 缩放时 `getBoundingClientRect()` 渲染尺寸 = **220×520**（390 与 1024 两视口均是）；
- 点「＋ 放大」一次（×1.25）后渲染为 **275×650** 并出现滚动/拖拽，证明可放大核对边角；
- 截图 `shots/shot-fixed-t2-lightbox-390.png`、`shot-fixed-t2-lightbox-1024.png`。
- 根路径 `/` 冷开（未登录）经路由落到 `/resale` 的独立检查 `verify/root_entry_check.cjs`
  也得到 `finalUrl=.../resale, cls=0.000044, T2 rendered=220x520`（退出码 0）。

### 4.3 R2 → R3 更正版次复验（页面稳定与披露有效同时成立）

探针以 `buyer/demo123` 登录（令牌注入 localStorage），在 390×844 同一浏览器上下文执行：

1. `POST /api/resale/test/reset` 复位到附件初始态（T2=R2、无承认）；
2. 初始 T2 卡片 `data-rev=R2 data-state=listed`；点击 T2「确认披露 · R2」
   → 卡片变为 `accepted-current`，按钮「✓ 已确认 R2」；
   `GET /api/resale/acceptances` 出现 T2/R2 快照：`conclusion_snapshot="底角磨损"`、
   220×520、`order_id=O-RS-T2 / refund_id=RF-RS-T2 / inspection_id=WI-RS-T2`
   （截图 `shots/shot-flow-r2-accepted.png`）。
3. 页面内执行 `await window.correctDisclosure('T2','R3')`（与附件测试接口同名同签名，
   实际调用 `POST /api/resale/test/correct`）→ 后端追加 R3 版本（更正说明：磨损范围与 R2
   一致、无开裂缺块，版次升 R3，照片仍为同一套 T2.png），服务参考版次变为 R3；
   卡片自动刷新为 `data-rev=R3 data-state=stale`，出现琥珀色「重新确认 · R3」按钮与
   更正横幅（截图 `shots/shot-flow-r3-stale.png`）。
4. 服务端强制：带买家令牌 `POST /items/T2/accept {rev:'R2'}` → **409 `VERSION_CHANGED`**
   （旧确认不能冒充当前版）。
5. 点击「重新确认 · R3」→ R3 承认成功，卡片 `accepted-current`；归档中 T2 同时存在
   **R2 与 R3 两条不可变快照**（截图 `shots/shot-flow-archive.png`）。
6. 归档中点击 `button[data-archive-view="T2|R2"]` → 灯箱标题「T2 · 已承认披露回看（R2 快照）」、
   版次徽章 `检查版次 R2`、结论行「检查结论 **底角磨损**」、图片实测 **220×520**、
   R2 仓检说明完整（截图 `shots/shot-flow-archive-r2-lightbox.png`）；
   再打开 `T2|R3` → 显示 R3 更正仓检说明（截图 `shots/shot-flow-archive-r3-lightbox.png`）。
7. 更正后用全新上下文对 R3 状态冷开两视口复测 CLS：390=**0.000044**、1024=**0.000013**，
   四卡位置仍 Δ0、首屏 4/4 可操作——**页面稳定与披露有效在版次更正后同时成立**。
8. 流程结束探针调用 `/api/resale/test/reset` 恢复附件初始 R2 状态，便于任何后续冷开/评分。

该阶段 16 项浏览器/API 断言全部 PASS（含登录、快照来源、钩子、409、双版本归档、
两个版本灯箱、R3 双视口 CLS）。

## 5. 父项目回归验证（同一工作区真实执行）

- 后端测试：`cd backend && .venv/bin/python -m pytest tests/` → **18 passed**
  （原 13 个：10 剧本断言/领域不变量/HTTP 流程；新增 `tests/test_resale.py` 5 个：
  四件来源目录、照片原始字节、核心 RMA/对账来源链、游客版次守卫+更正+归档、
  买家身份与 revise 角色分离+复位）。
- 既有 HTTP 端到端：启动 uvicorn 后 `.venv/bin/python scripts/verify_e2e.py`
  → **`VERIFY_OK`**，全部检查 PASS（静态托管/深链接、8 账号登录、10 剧本、
  lin 补证→批准预留→交寄→到场→验收→补发→妥投、全局 `reconcile()` 通过）。
  再售来源链与既有数据共存且不破坏对账。
- 前端：`cd frontend && ./node_modules/.bin/tsc --noEmit` 退出 0；
  `./node_modules/.bin/vite build` 成功（52 模块，CSS 21.2KB、JS 260.4KB）。
- 部署：根目录多阶段 `Dockerfile`（node 构建前端 → python:3.12-slim 运行）与
  `docker-compose.yml`（8000 端口、SQLite 卷）原样可用；新增照片位于
  `backend/app/resale_assets/`，会被 `COPY backend/app ./app` 一并打入镜像。
  **本验证容器内没有 `docker` CLI/守护进程**（与父项目 README 既有说明一致），
  因此未实际执行 `docker compose build`；已用同一套 Python 3.12 / Node 22 运行时、
  同一构建产物与 uvicorn 单进程完成上述全部等价验证。

## 6. 如何复现本报告

```bash
# A. 启动父项目（本机单进程，后端托管 frontend/dist）
cd /workspace/169-feature-4/frontend
/opt/node-22/bin/npm install --registry=https://registry.npmmirror.com   # 已安装可跳过
./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build

cd /workspace/169-feature-4/backend
/opt/python-3.12/bin/python3 -m venv .venv
.venv/bin/pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000

# B. （可选）启动附件冻结基线，用于对照轨迹
cd /tmp/fixture && /opt/python-3.12/bin/python3 lab.py dist     # 打印 http://127.0.0.1:<port>

# C. 运行完整实机探针（全局 Playwright + 镜像内 Chromium headless_shell）
cd /workspace/169-feature-4
NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node verify/resale_verify.cjs all \
  --app http://127.0.0.1:8000 --baseline http://127.0.0.1:<lab-port> --out verify/output
# 仅修复页：... fixed ；仅版本流程+R3 复验：... flow ；根入口检查：
NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node verify/root_entry_check.cjs http://127.0.0.1:8000
```

测试账号（密码均 `demo123`）：再售披露买家 `buyer`（买家小周）；
原售后链路账号 `lin`（T1/T2 原付款人）、`he`（T3/T4 原付款人）、
`cs01/wh01/wh02/fin01/dp01/admin` 同父项目 README。披露页本身免登录可浏览与以游客身份确认。

## 7. 结论

- 基线两视口 CLS 0.168 / 0.226、卡片最大位移 378px / 1127px、宽屏首屏仅 1/4 可操作，
  根因是图片未预留固有尺寸且位于结论/按钮之前。
- 修复后同一套图片与延迟下，两视口（含 R3 更正态）CLS ≈ 1e-5（≪ 0.08），
  四卡照片返回前后位置零位移，首屏 4/4 可操作，T2 原件入口真实打开 220×520 完整图并可缩放核对。
- R2 承认在 R3 到达后被服务端与页面共同判定失效、必须重新确认；R2/R3 承认均按
  「件号+版次」快照归档并可回看；后端 18 个测试与父项目 43 项 e2e/对账全部通过。
  **页面稳定与披露有效同时成立。**
