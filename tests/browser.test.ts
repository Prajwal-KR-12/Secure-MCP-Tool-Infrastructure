import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import type { Server } from 'node:http';
import { chromium, expect } from 'playwright/test';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../src/app.js';
import { migrate, type Database } from '../src/db.js';
import { seed } from '../scripts/seed.js';

test('browser: operator creates/updates; analyst reads; administrator inspects/deletes; mobile fits', { timeout: 60000 }, async () => {
  const engine = new PGlite();
  const db: Database = {
    query: (sql, params) => engine.query(sql, params),
    transaction: fn => engine.transaction(tx => fn({ query: (sql, params) => tx.query(sql, params) })),
    close: () => engine.close()
  };
  let server: Server | undefined;
  const executablePath = process.env.BROWSER_PATH ?? [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ].find(existsSync);
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  try {
    await migrate(db);
    const tokens = await seed(db);
    server = createApp(db).listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server!.once('listening', resolve));
    const address = server.address(); assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await mkdir('.qa', { recursive: true });
    await page.goto(url);
    await expect(page.getByRole('heading', { name: 'Open your workspace' })).toBeVisible();
    await page.screenshot({ path: '.qa/login-desktop.png', fullPage: true });
    async function login(role: string) {
      await page.getByLabel('Access token', { exact: true }).fill(tokens[role]);
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Support tickets' })).toBeVisible();
      await expect(page.getByText('Loading tickets…')).toHaveCount(0);
    }
    async function logout() {
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Open your workspace' })).toBeVisible();
    }
    await login('alpha_operator');
    await expect(page.getByRole('button', { name: 'Audit log', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Create ticket', exact: true }).click();
    await page.getByLabel('Customer account').selectOption('acct_alpha');
    await page.getByLabel('Title', { exact: true }).fill('Website login issue');
    await page.getByLabel('Description', { exact: true }).fill('Customer cannot sign in from the browser.');
    await page.getByRole('region', { name: 'Create ticket' }).getByRole('button', { name: 'Create ticket', exact: true }).click();
    await expect(page.getByText('Ticket created.', { exact: true })).toBeVisible();
    await page.getByLabel('Status', { exact: true }).selectOption('in_progress');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Ticket updated.', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete ticket', exact: true })).toHaveCount(0);
    await page.screenshot({ path: '.qa/operator-desktop.png', fullPage: true });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Support tickets' })).toBeVisible();
    await logout();
    await login('alpha_analyst');
    await expect(page.getByRole('button', { name: 'Create ticket', exact: true })).toHaveCount(0);
    await page.getByRole('button').filter({ hasText: 'Website login issue' }).click();
    await expect(page.getByLabel('Title', { exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    await logout();
    await login('alpha_administrator');
    await page.getByRole('button', { name: 'Audit log', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
    await page.getByLabel('Outcome', { exact: true }).selectOption('succeeded');
    await page.getByLabel('Tool', { exact: true }).selectOption('create_ticket');
    await expect(page.getByRole('button', { name: /^Inspect request/ }).first()).toBeVisible();
    await page.getByRole('button', { name: /^Inspect request/ }).first().click();
    await expect(page.getByRole('heading', { name: 'Request details' })).toBeVisible();
    await page.screenshot({ path: '.qa/audit-desktop.png', fullPage: true });
    await page.getByRole('button', { name: 'Tickets', exact: true }).click();
    await page.getByRole('button').filter({ hasText: 'Website login issue' }).click();
    await page.getByRole('button', { name: 'Delete ticket', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm delete' }).click();
    await expect(page.getByText('Ticket deleted. Its audit history is preserved.')).toBeVisible();
    await expect(page.getByRole('button').filter({ hasText: 'Website login issue' })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: '.qa/tickets-mobile.png', fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.getByRole('button', { name: 'Create ticket', exact: true }).click();
    await expect(page.getByLabel('Title', { exact: true })).toBeVisible();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await page.screenshot({ path: '.qa/create-mobile.png', fullPage: true });
    const cookies = await context.cookies();
    assert(cookies.some(cookie => cookie.name === 'mcp_session' && cookie.httpOnly && cookie.sameSite === 'Strict'));
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await browser.close();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await db.close();
  }
});
