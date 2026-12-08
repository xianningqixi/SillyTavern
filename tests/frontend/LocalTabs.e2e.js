/* global document, window */
import fs from 'node:fs/promises';
import { test, expect } from '@playwright/test';

const publicRoot = new URL('../../public/', import.meta.url);

for (const entry of ['/', '/st-compat/', '/st-compat/?view=test']) {
    test(`background tabs remain local at ${entry}`, async ({ page }) => {
        const remoteLoads = [];
        await page.route('http://tabs.test/**', async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (request.resourceType() === 'document') {
                await route.fulfill({ contentType: 'text/html', body: `
                    <base href="/">
                    <script src="/lib/jquery-3.5.1.min.js"></script>
                    <script src="/lib/jquery-ui.min.js"></script>
                    <div id="tabs">
                        <ul><li><a href="#global">Global</a></li><li><a href="#chat">Chat</a></li></ul>
                        <div id="global">Global backgrounds</div>
                        <div id="chat">Chat backgrounds</div>
                    </div>
                    <textarea id="send_textarea"></textarea>
                ` });
            } else if (request.resourceType() === 'script') {
                await route.fulfill({
                    contentType: 'text/javascript',
                    body: await fs.readFile(new URL(url.pathname.slice(1), publicRoot)),
                });
            } else {
                remoteLoads.push(url.pathname);
                await route.fulfill({ contentType: 'text/html', body: '<textarea id="send_textarea"></textarea>' });
            }
        });
        await page.goto(`http://tabs.test${entry}`);
        await page.evaluate(async () => {
            const { localizeTabLinks } = await import('/scripts/local-tabs.js');
            localizeTabLinks(document.getElementById('tabs'));
            window.$('#tabs').tabs();
        });
        await expect(page.getByText('Global backgrounds', { exact: true })).toBeVisible();
        await page.getByText('Chat', { exact: true }).click();
        await expect(page.getByText('Chat backgrounds', { exact: true })).toBeVisible();
        await expect(page.locator('#send_textarea')).toHaveCount(1);
        expect(remoteLoads).toEqual([]);
    });
}
