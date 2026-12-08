/*
 * 再售披露页 · 实机轨迹与 Layout Shift 验证探针（169-4）
 *
 * 用法（全局 Playwright 1.65 + 镜像内 Chromium headless_shell）：
 *   NODE_PATH=/opt/node-22/lib/node_modules /opt/node-22/bin/node verify/resale_verify.cjs all \
 *     --app http://127.0.0.1:8000 --baseline http://127.0.0.1:41675 --out verify/output
 *
 * 阶段：
 *   baseline  对附件冻结产物 lab.py（/ 窄屏 390×844、/desk.html 宽屏 1024×844，
 *             图片延迟 400/700/1000/1300ms）冷开，记录缺陷轨迹与 CLS。
 *   fixed     对父项目修复后的 /resale 做同样的冷开测量 + T2 220×520 完整图核对。
 *   flow      R2 确认 -> correctDisclosure('T2','R3') -> 重新确认 -> R2 归档回看
 *             -> 服务端旧版本拒绝 -> R3 状态下两视口复验 CLS -> 复位测试数据。
 *
 * 判定阈值：无近期输入（hadRecentInput=false）累计 CLS <= 0.08（两视口）；
 *           T2 灯箱实际渲染尺寸必须为 220×520（自然尺寸）。
 */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const CHROME_EXE = process.env.CHROME_EXE ||
  '/home/node/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const CLS_LIMIT = 0.08;
const IDS = ['T1', 'T2', 'T3', 'T4'];

function parseArgs(argv) {
  const args = { phase: argv[2] || 'all', app: 'http://127.0.0.1:8000', baseline: null, out: 'verify/output' };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') args.app = argv[++i];
    else if (a === '--baseline') args.baseline = argv[++i];
    else if (a === '--out') args.out = argv[++i];
  }
  return args;
}

// 注入到每个文档的探针：Layout Shift 记录 + 卡片位置/图片状态高频轨迹
const INIT_PROBE = `
window.__probe = { cls: 0, shifts: [], samples: [], born: {} };
(function () {
  try {
    var po = new PerformanceObserver(function (list) {
      for (var i = 0; i < list.getEntries().length; i++) {
        var e = list.getEntries()[i];
        if (!e.hadRecentInput) {
          window.__probe.cls += e.value;
          var srcs = (e.sources || []).map(function (s) {
            var n = s.node;
            if (!n || n.nodeType !== 1) return null;
            var r = n.getBoundingClientRect();
            return { tag: n.tagName.toLowerCase(), id: n.id || '', cls: typeof n.className === 'string' ? n.className : '',
                     x: Math.round(r.x * 100) / 100, y: Math.round(r.y * 100) / 100,
                     w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100 };
          }).filter(Boolean);
          window.__probe.shifts.push({ value: Math.round(e.value * 1e6) / 1e6, startTime: Math.round(e.startTime * 100) / 100, sources: srcs });
        }
      }
    });
    po.observe({ type: 'layout-shift', buffered: true });
  } catch (err) { window.__probe.observerError = String(err); }

  var t0 = performance.now();
  function cardId(el) {
    return el.getAttribute('data-item') || (el.querySelector('h2') ? el.querySelector('h2').textContent.trim() : '?');
  }
  function snap(el) {
    var r = el.getBoundingClientRect();
    var img = el.querySelector('img');
    return { top: Math.round(r.top * 100) / 100, left: Math.round(r.left * 100) / 100,
             w: Math.round(r.width * 100) / 100, h: Math.round(r.height * 100) / 100,
             imgComplete: img ? !!img.complete : null, imgNW: img ? img.naturalWidth : null,
             imgNH: img ? img.naturalHeight : null };
  }
  var seen = {};
  var n = 0;
  var timer = setInterval(function () {
    try {
      var cards = {};
      var els = document.querySelectorAll('article');
      for (var i = 0; i < els.length; i++) {
        var id = cardId(els[i]);
        cards[id] = snap(els[i]);
        if (!seen[id]) { seen[id] = true; window.__probe.born[id] = { t: Math.round((performance.now() - t0) * 100) / 100, rect: cards[id] }; }
      }
      window.__probe.samples.push({ t: Math.round((performance.now() - t0) * 100) / 100, cards: cards });
    } catch (e) {}
    if (++n > 180) clearInterval(timer); // 最多约 9s
  }, 50);
})();
`;

async function newTraceContext(browser, width, height, auth) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
  await context.addInitScript(INIT_PROBE);
  if (auth) {
    await context.addInitScript(([token, user]) => {
      try {
        localStorage.setItem('aftersales_token', token);
        localStorage.setItem('aftersales_user', JSON.stringify(user));
      } catch (e) {}
    }, [auth.token, auth.user]);
  }
  return context;
}

async function waitImagesSettled(page) {
  await page.waitForFunction(() => {
    const imgs = Array.from(document.querySelectorAll('article img'));
    return imgs.length >= 4 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  }, null, { timeout: 20000 });
  // 再留 1.2s 让解码、布局与 PerformanceObserver 回调落定
  await page.waitForTimeout(1200);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.waitForTimeout(200);
}

function summarizeTrajectory(probe) {
  const samples = probe.samples || [];
  const ids = IDS;
  const firstFull = samples.find((s) => ids.every((id) => s.cards && s.cards[id]));
  const before = firstFull ? firstFull.cards : {};
  const last = samples.length ? samples[samples.length - 1].cards : {};
  const perCard = {};
  for (const id of ids) {
    let maxDelta = 0;
    let prev = null;
    let firstImgDoneT = null;
    for (const s of samples) {
      const c = s.cards && s.cards[id];
      if (!c) continue;
      if (firstImgDoneT === null && c.imgComplete && c.imgNW > 0) firstImgDoneT = s.t;
      if (prev) maxDelta = Math.max(maxDelta, Math.abs(c.top - prev.top), Math.abs(c.left - prev.left));
      prev = c;
    }
    const b = before[id] || null;
    const a = last[id] || null;
    perCard[id] = {
      born: probe.born[id] || null,
      beforePhotos: b,
      afterStable: a,
      shiftTop: b && a ? Math.round((a.top - b.top) * 100) / 100 : null,
      shiftLeft: b && a ? Math.round((a.left - b.left) * 100) / 100 : null,
      maxFrameDeltaPx: Math.round(maxDelta * 100) / 100,
      firstImageDoneAtMs: firstImgDoneT,
    };
  }
  return { perCard, sampleCount: samples.length, durationMs: samples.length ? samples[samples.length - 1].t : 0 };
}

async function readOperable(page) {
  return await page.evaluate(() => {
    const vh = window.innerHeight;
    const row = (b) => {
      const r = b.getBoundingClientRect();
      return {
        id: b.dataset.accept || b.dataset.check || '',
        kind: b.dataset.accept ? 'accept' : 'view',
        text: (b.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 24),
        top: Math.round(r.top * 10) / 10, bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10,
        inFirstScreen: r.top >= -0.5 && r.bottom <= vh + 0.5 && r.width > 0 && r.height > 0,
        disabled: !!b.disabled,
      };
    };
    return {
      viewportH: vh,
      accept: Array.from(document.querySelectorAll('button[data-accept]')).map(row),
      view: Array.from(document.querySelectorAll('button[data-check]')).map(row),
    };
  });
}

async function openT2Lightbox(page, shotPath, doZoom) {
  await page.click('button[data-check="T2"]');
  await page.waitForSelector('dialog[open] img', { timeout: 6000 });
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog[open]');
    const i = d && d.querySelector('img');
    return i && i.complete && i.naturalWidth > 0;
  }, null, { timeout: 8000 });
  await page.waitForTimeout(350);
  const lb = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const i = d.querySelector('img');
    const r = i.getBoundingClientRect();
    const scroll = d.querySelector('.rs-lb-scroll') || d.querySelector('.modal-body') || d;
    const titleEl = d.querySelector('.rs-lb-title, h3, h2');
    const revEl = d.querySelector('.rs-lb-rev, [data-lb-rev]');
    return {
      naturalW: i.naturalWidth, naturalH: i.naturalHeight,
      renderedW: Math.round(r.width * 100) / 100, renderedH: Math.round(r.height * 100) / 100,
      src: (i.getAttribute('src') || '').split('?')[0],
      title: titleEl ? titleEl.textContent.trim() : '',
      rev: revEl ? revEl.textContent.trim() : '',
      scrollClientW: scroll.clientWidth, scrollScrollW: scroll.scrollWidth,
      scrollClientH: scroll.clientHeight, scrollScrollH: scroll.scrollHeight,
    };
  });
  let zoom = null;
  if (doZoom) {
    const zin = page.locator('dialog[open] [data-zoom="in"]');
    if (await zin.count()) {
      await zin.click();
      await page.waitForTimeout(250);
      zoom = await page.evaluate(() => {
        const d = document.querySelector('dialog[open]');
        const i = d.querySelector('img');
        const r = i.getBoundingClientRect();
        return { renderedW: Math.round(r.width * 100) / 100, renderedH: Math.round(r.height * 100) / 100 };
      });
    }
  }
  if (shotPath) await page.screenshot({ path: shotPath });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);
  return { ...lb, zoomAfterIn: zoom };
}

async function runColdTrace(browser, opts) {
  const { url, width, height, label, outDir, lightboxShot, zoom } = opts;
  const context = await newTraceContext(browser, width, height);
  const page = await context.newPage();
  const navStart = Date.now();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('article').length >= 4, null, { timeout: 15000 });
  // 立即抓一次卡片首现位置（此时延迟照片尚未返回）
  const earlyRects = await page.evaluate(() => Array.from(document.querySelectorAll('article')).map((el) => {
    const r = el.getBoundingClientRect();
    const img = el.querySelector('img');
    return { id: el.getAttribute('data-item') || (el.querySelector('h2')?.textContent.trim()),
      top: Math.round(r.top * 100) / 100, bottom: Math.round(r.bottom * 100) / 100,
      imgComplete: img ? img.complete : null, imgNW: img ? img.naturalWidth : null };
  }));
  await waitImagesSettled(page);
  const probe = await page.evaluate(() => window.__probe);
  const trajectory = summarizeTrajectory(probe);
  const operable = await readOperable(page);
  const shotList = path.join(outDir, `shot-list-${label}.png`);
  await page.screenshot({ path: shotList });
  let lightbox = null;
  try {
    lightbox = await openT2Lightbox(page, lightboxShot ? path.join(outDir, lightboxShot) : null, !!zoom);
  } catch (e) {
    lightbox = { error: String(e && e.message || e) };
  }
  const navMs = Date.now() - navStart;
  await context.close();
  return {
    label, url, viewport: { width, height }, navMs,
    cls: Math.round(probe.cls * 1e6) / 1e6,
    clsLimit: CLS_LIMIT, clsPass: probe.cls <= CLS_LIMIT + 1e-9,
    shiftCount: probe.shifts.length, shifts: probe.shifts,
    observerError: probe.observerError || null,
    earlyRectsBeforePhotos: earlyRects,
    trajectory, operable, lightbox,
    screenshots: { list: shotList, lightbox: lightboxShot ? path.join(outDir, lightboxShot) : null },
  };
}

async function apiFetch(base, method, p, body, token) {
  const resp = await fetch(base.replace(/\/$/, '') + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  return { status: resp.status, data };
}

async function runVersionFlow(browser, app, outDir, checks) {
  const result = { steps: [], checks };
  const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${typeof detail === 'string' ? detail : ''}`); };

  // 1) 复位再售测试数据到附件初始状态（T2=R2，无确认记录）
  const reset = await apiFetch(app, 'POST', '/api/resale/test/reset', {});
  result.steps.push({ step: 'reset', ...reset });
  check('测试复位 T2->R2', reset.status === 200 && reset.data?.ok, reset.data);

  // 2) 再售披露买家 buyer 登录（父项目既有演示体系中新增的买家账号）
  const login = await apiFetch(app, 'POST', '/api/auth/login', { username: 'buyer', password: 'demo123' });
  check('buyer 登录', login.status === 200 && login.data?.token, login.status);
  const token = login.data?.token;
  const user = login.data?.user;

  const context = await newTraceContext(browser, 390, 844, { token, user });
  const page = await context.newPage();
  await page.goto(app.replace(/\/$/, '') + '/resale', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('article').length >= 4, null, { timeout: 15000 });
  await waitImagesSettled(page);

  const cardState = async (id) => page.evaluate((id) => {
    const el = document.querySelector(`article[data-item="${id}"]`) || Array.from(document.querySelectorAll('article')).find((a) => a.querySelector('h2')?.textContent.includes(id));
    if (!el) return null;
    return { rev: el.getAttribute('data-rev'), state: el.getAttribute('data-state'), text: el.innerText.replace(/\s+/g, ' ').slice(0, 400) };
  }, id);

  // 3) 初始 T2 应为 R2 / listed
  const t2initial = await cardState('T2');
  check('初始 T2 版次 R2', t2initial && t2initial.rev === 'R2', t2initial);

  // 4) 买家按 R2 确认披露
  await page.click('button[data-accept="T2"]');
  await page.waitForFunction(() => {
    const el = document.querySelector('article[data-item="T2"]');
    return el && (el.getAttribute('data-state') === 'accepted-current' || /已确认/.test(el.innerText));
  }, null, { timeout: 8000 });
  await page.waitForTimeout(400);
  const t2afterR2 = await cardState('T2');
  check('R2 确认后卡片为已承认当前版', t2afterR2 && /已确认|已承认/.test(t2afterR2.text), t2afterR2?.text?.slice(0, 160));

  const acc1 = await apiFetch(app, 'GET', '/api/resale/acceptances', undefined, token);
  const t2r2 = (acc1.data?.acceptances || []).find((a) => a.item_id === 'T2' && a.rev === 'R2');
  check('服务端记录 T2/R2 承认快照（含原订单/退款/仓检来源）',
    acc1.status === 200 && t2r2 && t2r2.order_id && t2r2.refund_id && t2r2.inspection_id && t2r2.conclusion_snapshot === '底角磨损',
    t2r2 ? { item: t2r2.item_id, rev: t2r2.rev, order: t2r2.order_id, refund: t2r2.refund_id, inspection: t2r2.inspection_id, conclusion: t2r2.conclusion_snapshot } : acc1.data);
  await page.screenshot({ path: path.join(outDir, 'shot-flow-r2-accepted.png') });

  // 5) 测试接口模拟仓检更正 R2 -> R3（与附件 window.correctDisclosure 同名同签名）
  const corr = await page.evaluate(async () => {
    if (typeof window.correctDisclosure !== 'function') return { error: 'window.correctDisclosure 不存在' };
    return await window.correctDisclosure('T2', 'R3');
  });
  result.steps.push({ step: 'correctDisclosure', corr });
  check('window.correctDisclosure(T2,R3) 返回新参考版次', corr && (corr.current_rev === 'R3' || corr.rev === 'R3' || corr.ok), corr);

  await page.waitForFunction(() => {
    const el = document.querySelector('article[data-item="T2"]');
    return el && el.getAttribute('data-rev') === 'R3' && el.getAttribute('data-state') === 'stale';
  }, null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const t2r3stale = await cardState('T2');
  check('R3 到达后 T2 卡片回到“需重新确认”', t2r3stale && t2r3stale.rev === 'R3' && t2r3stale.state === 'stale', t2r3stale);
  const banner = await page.evaluate(() => document.querySelector('[data-revision-banner]')?.textContent?.replace(/\s+/g, ' ').trim() || '');
  check('页面出现版次更正/重新确认提示', /R3|重新确认|更正/.test(banner), banner);
  await page.screenshot({ path: path.join(outDir, 'shot-flow-r3-stale.png') });

  // 6) 服务端强制：用旧版 R2 提交确认必须被拒绝
  const staleAccept = await apiFetch(app, 'POST', '/api/resale/items/T2/accept', { rev: 'R2' }, token);
  check('服务端拒绝旧版 R2 确认（VERSION_CHANGED）', staleAccept.status >= 400 && (staleAccept.data?.code === 'VERSION_CHANGED' || /版本/.test(staleAccept.data?.detail || '')),
    { status: staleAccept.status, code: staleAccept.data?.code, detail: staleAccept.data?.detail });

  // 7) 按 R3 重新确认
  await page.click('button[data-accept="T2"]');
  await page.waitForFunction(() => {
    const el = document.querySelector('article[data-item="T2"]');
    return el && el.getAttribute('data-rev') === 'R3' && el.getAttribute('data-state') === 'accepted-current';
  }, null, { timeout: 8000 });
  await page.waitForTimeout(400);
  const t2r3ok = await cardState('T2');
  check('按 R3 重新确认成功', t2r3ok && t2r3ok.state === 'accepted-current', t2r3ok);
  const acc2 = await apiFetch(app, 'GET', '/api/resale/acceptances', undefined, token);
  const t2rows = (acc2.data?.acceptances || []).filter((a) => a.item_id === 'T2').map((a) => ({ rev: a.rev, note: a.note, accepted_at: a.accepted_at }));
  check('归档同时保留 T2/R2 旧承认与 T2/R3 新承认', t2rows.some((r) => r.rev === 'R2') && t2rows.some((r) => r.rev === 'R3'), t2rows);

  // 8) 回看已确认披露：打开归档面板，按原件+版本回看 R2
  await page.click('button[data-archive-open]');
  await page.waitForSelector('[data-archive-panel]', { timeout: 4000 });
  await page.waitForTimeout(300);
  const archiveText = await page.evaluate(() => document.querySelector('[data-archive-panel]')?.innerText.replace(/\s+/g, ' ') || '');
  check('归档面板列出 T2·R2 与 T2·R3', /T2/.test(archiveText) && /R2/.test(archiveText) && /R3/.test(archiveText), archiveText.slice(0, 300));
  await page.screenshot({ path: path.join(outDir, 'shot-flow-archive.png') });

  await page.click('button[data-archive-view="T2|R2"]');
  await page.waitForSelector('dialog[open] img', { timeout: 6000 });
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog[open]'); const i = d && d.querySelector('img');
    return i && i.complete && i.naturalWidth > 0;
  }, null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const lbR2 = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]'); const i = d.querySelector('img'); const r = i.getBoundingClientRect();
    return { nat: `${i.naturalWidth}x${i.naturalHeight}`, rendered: `${Math.round(r.width)}x${Math.round(r.height)}`,
      title: d.querySelector('.rs-lb-title')?.textContent.trim(), rev: d.querySelector('.rs-lb-rev')?.textContent.trim(),
      conclusion: d.querySelector('.rs-lb-conclusion')?.textContent.trim(),
      note: d.querySelector('.rs-lb-note')?.textContent.trim() };
  });
  check('按 T2/R2 原件版本回看：完整图仍为 220×520、结论快照为“底角磨损”、版次 R2',
    lbR2.nat === '220x520' && lbR2.rendered === '220x520' && /底角磨损/.test(lbR2.conclusion || '') && /R2/.test(lbR2.rev || ''), lbR2);
  await page.screenshot({ path: path.join(outDir, 'shot-flow-archive-r2-lightbox.png') });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(200);

  await page.click('button[data-archive-view="T2|R3"]');
  await page.waitForSelector('dialog[open] img', { timeout: 6000 });
  await page.waitForFunction(() => {
    const d = document.querySelector('dialog[open]'); const i = d && d.querySelector('img');
    return i && i.complete && i.naturalWidth > 0;
  }, null, { timeout: 8000 });
  await page.waitForTimeout(300);
  const lbR3 = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return { rev: d.querySelector('.rs-lb-rev')?.textContent.trim(), note: d.querySelector('.rs-lb-note')?.textContent.trim(),
      nat: (() => { const i = d.querySelector('img'); return `${i.naturalWidth}x${i.naturalHeight}`; })() };
  });
  check('按 T2/R3 更正版回看：显示 R3 仓检说明', /R3/.test(lbR3.rev || '') && /磨损|更正|复核/.test(lbR3.note || ''), lbR3);
  await page.screenshot({ path: path.join(outDir, 'shot-flow-archive-r3-lightbox.png') });
  await page.keyboard.press('Escape');
  await context.close();
  result.linAcceptances = acc2.data?.acceptances || [];
  return result;
}

async function main() {
  const args = parseArgs(process.argv);
  fs.mkdirSync(args.out, { recursive: true });
  fs.mkdirSync(path.join(args.out, 'shots'), { recursive: true });
  const report = { generatedAt: new Date().toISOString(), chromeExe: CHROME_EXE, clsLimit: CLS_LIMIT, phases: {}, checks: [] };
  const checks = report.checks;
  const check = (name, ok, detail) => { checks.push({ name, ok: !!ok, detail: detail ?? null }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ::  ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };

  const browser = await chromium.launch({ executablePath: CHROME_EXE, args: ['--no-sandbox', '--disable-crash-reporter', '--disable-dev-shm-usage'] });
  try {
    if (args.phase === 'baseline' || args.phase === 'all') {
      if (!args.baseline) throw new Error('baseline 阶段需要 --baseline <lab url>');
      console.log('\n===== 基线：附件冻结产物（缺陷复现）=====');
      const base = args.baseline.replace(/\/$/, '');
      report.phases.baselineMobile = await runColdTrace(browser, {
        url: base + '/', width: 390, height: 844, label: 'baseline-390', outDir: path.join(args.out, 'shots'),
        lightboxShot: 'shot-baseline-t2-lightbox-390.png', zoom: false,
      });
      report.phases.baselineDesk = await runColdTrace(browser, {
        url: base + '/desk.html', width: 1024, height: 844, label: 'baseline-1024', outDir: path.join(args.out, 'shots'),
        lightboxShot: 'shot-baseline-t2-lightbox-1024.png', zoom: false,
      });
      for (const [k, t] of Object.entries(report.phases)) {
        console.log(`[baseline ${k}] CLS=${t.cls} shifts=${t.shiftCount} operableAcceptFirst=${t.operable.accept.filter((b) => b.inFirstScreen).length}/4`);
        console.log('  T2 lightbox:', JSON.stringify(t.lightbox));
      }
    }

    if (args.phase === 'fixed' || args.phase === 'all') {
      console.log('\n===== 修复后：父项目 /resale（R2 初始态冷开）=====');
      await apiFetch(args.app, 'POST', '/api/resale/test/reset', {});
      report.phases.fixedMobileR2 = await runColdTrace(browser, {
        url: args.app.replace(/\/$/, '') + '/resale', width: 390, height: 844, label: 'fixed-r2-390',
        outDir: path.join(args.out, 'shots'), lightboxShot: 'shot-fixed-t2-lightbox-390.png', zoom: true,
      });
      report.phases.fixedDeskR2 = await runColdTrace(browser, {
        url: args.app.replace(/\/$/, '') + '/resale', width: 1024, height: 844, label: 'fixed-r2-1024',
        outDir: path.join(args.out, 'shots'), lightboxShot: 'shot-fixed-t2-lightbox-1024.png', zoom: true,
      });
      for (const [k, t] of Object.entries(report.phases)) {
        if (!k.startsWith('fixed')) continue;
        const acceptFirst = t.operable.accept.filter((b) => b.inFirstScreen).length;
        const viewFirst = t.operable.view.filter((b) => b.inFirstScreen).length;
        console.log(`[fixed ${k}] CLS=${t.cls} pass=${t.clsPass} shifts=${t.shiftCount} accept首屏=${acceptFirst}/4 view首屏=${viewFirst}/4`);
        console.log('  T2 lightbox:', JSON.stringify(t.lightbox));
        check(`CLS ${t.label} <= 0.08`, t.clsPass, { cls: t.cls });
        check(`首屏可直接确认件数 ${t.label} = 4`, acceptFirst === 4, { acceptFirst, buttons: t.operable.accept });
        check(`首屏可直接查看完整图件数 ${t.label} = 4`, viewFirst === 4, { viewFirst });
        const lb = t.lightbox;
        check(`T2 完整图自然尺寸 220x520 (${t.label})`, lb && lb.naturalW === 220 && lb.naturalH === 520, lb && { nat: `${lb.naturalW}x${lb.naturalH}` });
        check(`T2 灯箱按原尺寸渲染 220x520 (${t.label})`, lb && Math.abs(lb.renderedW - 220) < 1.5 && Math.abs(lb.renderedH - 520) < 1.5, lb && { rendered: `${lb.renderedW}x${lb.renderedH}` });
        if (lb?.zoomAfterIn) check(`灯箱放大可用 (${t.label})`, lb.zoomAfterIn.renderedW > lb.renderedW + 10, { before: lb.renderedW, after: lb.zoomAfterIn.renderedW });
        // 照片前后卡片位置必须一致（保留位生效）
        for (const id of IDS) {
          const c = t.trajectory.perCard[id];
          check(`卡片 ${id} 照片返回前后位置不变 (${t.label})`, c.shiftTop !== null && Math.abs(c.shiftTop) < 0.5 && Math.abs(c.shiftLeft) < 0.5, c);
        }
      }
    }

    if (args.phase === 'flow' || args.phase === 'all') {
      console.log('\n===== 版本更正流程 + R3 复验 =====');
      report.flow = await runVersionFlow(browser, args.app, path.join(args.out, 'shots'), checks);
      // R3 状态下两视口冷开复验稳定性
      report.phases.fixedMobileR3 = await runColdTrace(browser, {
        url: args.app.replace(/\/$/, '') + '/resale', width: 390, height: 844, label: 'fixed-r3-390',
        outDir: path.join(args.out, 'shots'), lightboxShot: 'shot-fixed-r3-t2-lightbox-390.png', zoom: false,
      });
      report.phases.fixedDeskR3 = await runColdTrace(browser, {
        url: args.app.replace(/\/$/, '') + '/resale', width: 1024, height: 844, label: 'fixed-r3-1024',
        outDir: path.join(args.out, 'shots'), lightboxShot: 'shot-fixed-r3-t2-lightbox-1024.png', zoom: false,
      });
      for (const k of ['fixedMobileR3', 'fixedDeskR3']) {
        const t = report.phases[k];
        console.log(`[corrected ${k}] CLS=${t.cls} pass=${t.clsPass}`);
        check(`更正版次后 CLS ${t.label} <= 0.08`, t.clsPass, { cls: t.cls });
      }
      // 收尾：恢复附件初始 R2 状态，便于任何后续冷开/评分
      await apiFetch(args.app, 'POST', '/api/resale/test/reset', {});
      report.resetAfterFlow = true;
    }
  } finally {
    await browser.close();
  }

  report.allPassed = checks.every((c) => c.ok);
  fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`\n报告已写入 ${path.join(args.out, 'report.json')}`);
  console.log(`总体检查：${checks.filter((c) => c.ok).length}/${checks.length} 通过 -> ${report.allPassed ? 'ALL_PASS' : 'HAS_FAILURE'}`);
  process.exit(report.allPassed ? 0 : 2);
}

main().catch((e) => { console.error('PROBE_FATAL', e); process.exit(1); });
