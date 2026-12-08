/* 根入口兼容检查：未登录冷开 http://host:8000/ 应经 React 路由落到公开的 /resale，
 * 且同样满足 CLS ≤ 0.08、四张卡片与 T2 原尺寸灯箱可用。 */
const { chromium } = require('playwright');
const EXE = process.env.CHROME_EXE || '/home/node/.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell';
const APP = process.argv[2] || 'http://127.0.0.1:8000';

(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  await context.addInitScript(`
    window.__cls = 0;
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; })
      .observe({ type: 'layout-shift', buffered: true });
  `);
  const page = await context.newPage();
  await page.goto(APP + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#list article').length >= 4, null, { timeout: 15000 });
  await page.waitForFunction(() => {
    const imgs = [...document.querySelectorAll('#list article img')];
    return imgs.length >= 4 && imgs.every((i) => i.complete && i.naturalWidth > 0);
  }, null, { timeout: 20000 });
  await page.waitForTimeout(1500);
  const url = page.url();
  const cls = await page.evaluate(() => window.__cls);
  const t2 = await page.evaluate(() => {
    const b = document.querySelector('button[data-check="T2"]');
    b.click();
    return new Promise((resolve) => {
      const t = setInterval(() => {
        const i = document.querySelector('#detail img');
        if (i && i.complete && i.naturalWidth === 220) {
          clearInterval(t);
          const r = i.getBoundingClientRect();
          resolve({ nat: `${i.naturalWidth}x${i.naturalHeight}`, rendered: `${Math.round(r.width)}x${Math.round(r.height)}` });
        }
      }, 100);
      setTimeout(() => { clearInterval(t); resolve({ error: 'timeout' }); }, 10000);
    });
  });
  console.log(JSON.stringify({ finalUrl: url, cls: Math.round(cls * 1e6) / 1e6, t2Lightbox: t2 }, null, 2));
  const ok = url.endsWith('/resale') && cls <= 0.08 && t2.nat === '220x520' && t2.rendered === '220x520';
  await browser.close();
  process.exit(ok ? 0 : 2);
})().catch((e) => { console.error(e); process.exit(1); });
