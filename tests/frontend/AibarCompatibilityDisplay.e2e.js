/* global document, window */
import fs from 'node:fs/promises';
import { test, expect } from '@playwright/test';

const publicRoot = new URL('../../public/', import.meta.url);
// 复现地牢的 1920×1080 固定画布和自适应缩放，只包含无剧情的显示/表单测试。
const frameHtml = `<!doctype html><style>
    *{box-sizing:border-box}html,body{margin:0;overflow:hidden!important}
    .ui-viewport{position:relative;width:100vw;height:100vh;overflow:hidden;background:#18202f}
    .ui-stage{position:absolute;left:50%;top:50%;width:1920px;height:1080px;transform-origin:center;color:#eee;padding:80px;font:26px sans-serif}
    button,input{font:inherit;padding:16px}#far{position:absolute;right:20px;bottom:20px}
    </style><div class="ui-viewport"><div class="ui-stage"><h1>画面显示测试</h1>
    <p id="reading">地图与状态文字应清晰可读</p><button id="count">计数 0</button><input placeholder="测试名字"><button id="far">右下角</button></div></div>
    <script>parent.frameLoads=(parent.frameLoads||0)+1;let count=0;
    document.querySelector('#count').onclick=e=>e.target.textContent='计数 '+(++count);
    function size(){document.querySelector('.ui-stage').style.transform='translate(-50%,-50%) scale('+Math.min(innerWidth/1920,innerHeight/1080,1)+')';frameElement.style.height=document.body.scrollHeight+'px'}
    addEventListener('resize',size);size();</script>`;

test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.route('http://display.test/**', async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === '/st-compat/') {
            await route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
                <link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/css/aibar-compat.css">
                <style>:root{--sheldWidth:50vw;--topBarBlockSize:40px;--bottomFormBlockSize:50px}body{background:#10151d}#form_sheld{flex:0 0 50px}#send_textarea{height:44px;width:100%}</style>
                <body class="aibar-compat-mode"><div id="sheld"><div id="aibar-compat-banner"><span class="aibar-compat-copy">ST 兼容模式 · 显示测试</span><button>返回 AIBAR</button></div>
                <div id="chat"><div class="mes" id="earlier"><div class="mes_text">历史消息</div></div>
                <div class="mes" id="game"><div class="mesAvatarWrapper">头像</div><div class="mes_block"><div class="ch_name">界面</div><div class="mes_text"><div class="TH-render"><iframe id="card"></iframe></div></div></div></div></div>
                <div id="form_sheld"><textarea id="send_textarea" placeholder="输入消息"></textarea></div></div></body>` });
        } else if (['/style.css', '/css/aibar-compat.css', '/scripts/aibar-compat-display.js'].includes(pathname)) {
            await route.fulfill({ contentType: pathname.endsWith('.js') ? 'text/javascript' : 'text/css', body: await fs.readFile(new URL(pathname.slice(1), publicRoot)) });
        } else {
            await route.fulfill({ body: '' });
        }
    });
    await page.goto('http://display.test/st-compat/');
    await page.locator('#card').evaluate((frame, html) => { frame.srcdoc = html; }, frameHtml);
    await expect(page.frameLocator('#card').locator('#reading')).toBeVisible();
    await page.evaluate(async () => {
        const { mountAibarCompatibilityDisplay } = await import('/scripts/aibar-compat-display.js');
        window.mountDisplay = () => mountAibarCompatibilityDisplay(document.getElementById('aibar-compat-banner'), { storage: window.localStorage, cardKey: 'display-fixture' });
        window.cleanupDisplay = window.mountDisplay();
    });
    await expect(page.locator('#card')).toHaveClass(/aibar-fixed-viewport/);
});

test('widens the chat, fixes the 150px viewport and truly magnifies an auto-fitting canvas without reloading', async ({ page }) => {
    const before = await page.locator('#card').boundingBox();
    expect(before.width).toBeGreaterThan(1200);
    expect(before.height).toBeGreaterThan(600);
    await page.frameLocator('#card').locator('#count').click();
    await page.frameLocator('#card').locator('input').fill('显示测试员');
    const canvasBefore = await page.locator('#card').evaluate(frame => ({
        width: frame.contentDocument.querySelector('.ui-stage').getBoundingClientRect().width * frame.getBoundingClientRect().width / frame.offsetWidth,
        viewport: frame.contentWindow.innerWidth,
    }));
    await page.getByRole('button', { name: '放大卡片画面', exact: true }).click();
    await page.getByRole('button', { name: '放大卡片画面', exact: true }).click();
    await expect(page.locator('.aibar-display-percent')).toHaveText('150%');
    // iframe 内坐标不含外层 CSS zoom；换算到页面上的实际像素尺寸。
    const canvasAfter = await page.locator('#card').evaluate(frame => ({
        width: frame.contentDocument.querySelector('.ui-stage').getBoundingClientRect().width * frame.getBoundingClientRect().width / frame.offsetWidth,
        viewport: frame.contentWindow.innerWidth,
    }));
    expect(Math.abs(canvasAfter.viewport - canvasBefore.viewport)).toBeLessThan(5);
    expect(canvasAfter.width / canvasBefore.width).toBeGreaterThan(1.45);
    expect(await page.locator('.TH-render').evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect(page.frameLocator('#card').locator('input')).toHaveValue('显示测试员');
    await expect(page.frameLocator('#card').locator('#count')).toHaveText('计数 1');
    expect(await page.evaluate(() => window.frameLoads)).toBe(1);
    const countPosition = await page.locator('#card').evaluate(frame => {
        const rect = frame.contentDocument.querySelector('#count').getBoundingClientRect();
        const outer = frame.getBoundingClientRect();
        const factor = outer.width / frame.offsetWidth;
        return { x: outer.x + (rect.x + rect.width / 2) * factor, y: outer.y + (rect.y + rect.height / 2) * factor };
    });
    await page.mouse.click(countPosition.x, countPosition.y);
    await expect(page.frameLocator('#card').locator('#count')).toHaveText('计数 2');
    await page.locator('.TH-render').evaluate(el => { el.scrollLeft = el.scrollWidth; el.scrollTop = el.scrollHeight; });
    expect(await page.locator('.TH-render').evaluate(el => el.scrollLeft > 0 && el.scrollTop > 0)).toBe(true);
    await page.screenshot({ path: '/tmp/aibar-compat-display-scroll.png' });
    await page.getByRole('button', { name: '恢复卡片画面至 100%', exact: true }).click();
    await expect(page.locator('.aibar-display-percent')).toHaveText('100%');
});

test('expand, iframe Escape and fullscreen retain controls, composer and the existing runtime', async ({ page }) => {
    await page.getByRole('button', { name: '展开卡片', exact: true }).click();
    await expect(page.locator('#earlier')).toBeHidden();
    await expect(page.locator('#send_textarea')).toBeVisible();
    const shell = await page.locator('#sheld').boundingBox();
    expect(shell.width).toBe(1440);
    expect(shell.y).toBe(0);
    await page.frameLocator('#card').locator('input').press('Escape');
    await expect(page.getByRole('button', { name: '展开卡片', exact: true })).toBeVisible();
    await expect(page.locator('#earlier')).toBeVisible();
    await page.getByRole('button', { name: '全屏显示兼容页', exact: true }).click();
    await expect(page.getByRole('button', { name: '退出全屏', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '退出全屏', exact: true }).click();
    expect(await page.evaluate(() => window.frameLoads)).toBe(1);
});

test('settings survive remount, late/replaced frames inherit zoom and a removed focused message restores chat', async ({ page }) => {
    await page.getByLabel('聊天区域宽度').selectOption('full');
    await page.getByRole('button', { name: '放大卡片画面', exact: true }).click();
    await page.evaluate(() => { window.cleanupDisplay(); window.cleanupDisplay = window.mountDisplay(); });
    await expect(page.getByLabel('聊天区域宽度')).toHaveValue('full');
    await expect(page.locator('.aibar-display-percent')).toHaveText('125%');
    await page.locator('#card').evaluate((frame, html) => {
        const next = document.createElement('iframe');
        next.id = 'card';
        next.srcdoc = html;
        frame.replaceWith(next);
    }, frameHtml);
    await expect(page.locator('#card')).toHaveClass(/aibar-fixed-viewport/);
    await expect(page.locator('#card')).toHaveCSS('zoom', '1.25');
    await page.getByRole('button', { name: '展开卡片', exact: true }).click();
    await page.locator('#game').evaluate(el => el.remove());
    await expect(page.getByRole('button', { name: '展开卡片', exact: true })).toBeDisabled();
    await expect(page.locator('#earlier')).toBeVisible();
});

test('narrow screens keep display buttons and composer on screen at 200%', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (let i = 0; i < 4; i++) await page.getByRole('button', { name: '放大卡片画面', exact: true }).click();
    await expect(page.locator('.aibar-display-percent')).toHaveText('200%');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const controls = await page.locator('.aibar-display-controls').boundingBox();
    expect(controls.x).toBeGreaterThanOrEqual(0);
    expect(controls.x + controls.width).toBeLessThanOrEqual(390);
    await expect(page.locator('#send_textarea')).toBeVisible();
    await page.screenshot({ path: '/tmp/aibar-compat-display-mobile.png' });
});
