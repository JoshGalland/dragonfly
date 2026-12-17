// End-to-end checks of attachments: images and files in chat (file chooser and paste), the full-size viewer, and
// files on an issue. Run with ./test-e2e/run.sh.
import { test, expect, type Browser, type Page } from '@playwright/test';

const SHOTS = process.env.E2E_SHOTS ?? './results/shots';
const TOKEN = process.env.E2E_TOKEN!;
const run = Date.now().toString(36);
// Two small PNGs (64×48 blue, 300×200 orange).
const BLUE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAfUlEQVRoge2SwQ0AQRCC7IvurmjeV4aZrAkFgDF8niZ1AxZgfUV2Ie+SugELsL4iu5B3Sd2ABVhfkV3Iu6RuwAKsr8gu5F1SN2AB1ldkF/IuqRuwAOsrsgt5l9QNWID1FdmFvEvqBizA+orsQt4ldQMWYH1FdiHvkroBjwf8XxJlLebCunAAAAAASUVORK5CYII=',
  'base64',
);

function watch(page: Page) {
  const problems: string[] = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  return problems;
}

async function signedIn(browser: Browser) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: 'Australia/Sydney', locale: 'en-AU' });
  await ctx.addInitScript((t) => sessionStorage.setItem('dfly.token', t), TOKEN);
  const page = await ctx.newPage();
  return { ctx, page, problems: watch(page) };
}

/** A PNG made in the page (a canvas), so each test sends different bytes. */
async function canvasPng(page: Page, w: number, h: number, color: string): Promise<Buffer> {
  const b64 = await page.evaluate(
    ([w, h, color]) => {
      const c = document.createElement('canvas');
      c.width = w as number;
      c.height = h as number;
      const g = c.getContext('2d')!;
      g.fillStyle = color as string;
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#fff';
      g.fillRect(10, 10, 40, 20);
      return c.toDataURL('image/png').split(',')[1]!;
    },
    [w, h, color] as const,
  );
  return Buffer.from(b64, 'base64');
}

const composer = (page: Page) => page.locator('section[aria-label="Messages"] textarea');
const messages = (page: Page) => page.locator('section[aria-label="Messages"] [role="log"]');

/** The image loaded (decoded with a real size), not just present. */
async function expectLoaded(img: ReturnType<Page['locator']>) {
  await expect(img).toBeVisible();
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);
}

test('chat: attach an image with the file chooser, see the thumbnail, open it full size', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await page.goto('/chat/general');
  await expect(composer(page)).toBeVisible();
  const png = await canvasPng(page, 900, 600, '#2563eb');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files' }).first().click();
  await (await chooser).setFiles({ name: `screen-${run}.png`, mimeType: 'image/png', buffer: png });
  const tray = page.getByRole('list', { name: 'Attachments to send' });
  await expect(tray.locator('[data-upload="done"]')).toHaveCount(1);
  await composer(page).fill(`Screenshot ${run}`);
  await page.screenshot({ path: `${SHOTS}/attach-composer.png` });
  await composer(page).press('Enter');
  await expect(tray).toHaveCount(0);
  const msg = messages(page).locator('article').filter({ hasText: `Screenshot ${run}` }).last();
  const thumb = msg.getByRole('img', { name: `screen-${run}.png` });
  await expectLoaded(thumb);
  await expect(msg).not.toHaveClass(/opacity-60/); // confirmed by the server, not just optimistic
  await page.screenshot({ path: `${SHOTS}/attach-message.png` });

  await msg.getByRole('button', { name: `Open screen-${run}.png` }).click();
  const viewer = page.getByRole('dialog', { name: new RegExp(`screen-${run}.png`) });
  await expect(viewer).toBeVisible();
  const full = viewer.getByRole('img', { name: `screen-${run}.png` });
  await expectLoaded(full);
  expect(await full.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(900);
  await expect(viewer.getByRole('link', { name: `Download screen-${run}.png` })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/attach-lightbox.png` });
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  expect(problems).toEqual([]);
  await ctx.close();
});

test('chat: paste an image, and send a log file that shows as a file card', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await page.goto('/chat/general');
  await expect(composer(page)).toBeVisible();
  // Paste an image (as a screenshot tool would put it on the clipboard).
  const png = await canvasPng(page, 320, 240, '#16a34a');
  await composer(page).focus();
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], 'image.png', { type: 'image/png' }));
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, png.toString('base64'));
  const tray = page.getByRole('list', { name: 'Attachments to send' });
  await expect(tray.locator('[data-upload="done"]')).toHaveCount(1);
  // A message with only a file is fine.
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(tray).toHaveCount(0);
  const pasted = messages(page).getByRole('img', { name: 'image.png' }).last();
  await expectLoaded(pasted);

  // A log file: a card with its name, size and a download link.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach files' }).first().click();
  await (await chooser).setFiles({ name: `build-${run}.log`, mimeType: 'text/plain', buffer: Buffer.from('FAIL test/x.ts\n'.repeat(50)) });
  await expect(tray.locator('[data-upload="done"]')).toHaveCount(1);
  await composer(page).fill(`Build log ${run}`);
  await composer(page).press('Enter');
  const msg = messages(page).locator('article').filter({ hasText: `Build log ${run}` }).last();
  const card = msg.getByRole('list', { name: 'Files' }).getByRole('listitem');
  await expect(card).toContainText(`build-${run}.log`);
  await expect(card).toContainText('750 B');
  const link = card.getByRole('link', { name: `Download build-${run}.log` });
  const href = await link.getAttribute('href');
  expect(href).toMatch(/^\/files\/att_[\w-]+\/full\?exp=\d+&sig=[\w-]+&download=1$/);
  const res = await page.request.get(href!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-disposition']).toMatch(/^attachment;/);
  expect(res.headers()['content-security-policy']).toBe("default-src 'none'; sandbox");
  await page.screenshot({ path: `${SHOTS}/attach-file-card.png` });
  expect(problems).toEqual([]);
  await ctx.close();
});

test('issue: attach a screenshot to the issue and a file to a note', async ({ browser }) => {
  const { ctx, page, problems } = await signedIn(browser);
  await page.goto('/issues/YT-3');
  const section = page.getByRole('region', { name: /^Attachments/ });
  await expect(section).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await section.getByRole('button', { name: 'Attach files' }).click();
  await (await chooser).setFiles({ name: `issue-${run}.png`, mimeType: 'image/png', buffer: BLUE });
  const thumb = section.getByRole('img', { name: `issue-${run}.png` });
  await expectLoaded(thumb);
  await expect(section.getByRole('heading')).toContainText('Attachments 1');

  // A note with a file.
  const notes = page.getByRole('region', { name: /^Timeline/ });
  const noteChooser = page.waitForEvent('filechooser');
  await notes.getByRole('button', { name: 'Attach files' }).click();
  await (await noteChooser).setFiles({ name: `trace-${run}.txt`, mimeType: 'text/plain', buffer: Buffer.from('at Router.send(Router.kt:120)\n') });
  await expect(notes.locator('[data-upload="done"]')).toHaveCount(1);
  await page.getByLabel('Add a note').fill(`Stack trace attached ${run}`);
  await notes.getByRole('button', { name: 'Add note' }).click();
  const note = notes.getByRole('listitem').filter({ hasText: `Stack trace attached ${run}` });
  await expect(note.getByRole('link', { name: `Download trace-${run}.txt` })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/attach-issue.png`, fullPage: true });

  // The viewer opens from the issue too.
  await section.getByRole('button', { name: `Open issue-${run}.png` }).click();
  const viewer = page.getByRole('dialog', { name: new RegExp(`issue-${run}.png`) });
  await expectLoaded(viewer.getByRole('img', { name: `issue-${run}.png` }));
  await viewer.getByRole('button', { name: 'Close' }).click();
  await expect(viewer).toBeHidden();
  expect(problems).toEqual([]);
  await ctx.close();
});
