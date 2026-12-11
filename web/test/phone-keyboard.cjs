const assert = require('node:assert/strict');
const { join } = require('node:path');

module.exports = async function checkPhoneKeyboard(page, { scene, out, terminalInputs, screenshots }) {
  const landscape = scene.width > scene.height;
  const visibleHeight = landscape ? 170 : 460;
  const offset = landscape ? 48 : 135;
  const viewport = async (height, top, expected = { height, top }) => {
    // Playwright has no iOS system keyboard. Simulate WebKit resizing and panning independently.
    await page.evaluate(({ height, top }) => {
      const vv = window.visualViewport;
      Object.defineProperty(vv, 'height', { configurable: true, value: height });
      Object.defineProperty(vv, 'offsetTop', { configurable: true, value: top });
      vv.dispatchEvent(new Event('resize'));
      vv.dispatchEvent(new Event('scroll'));
    }, { height, top });
    await page.waitForFunction(({ height, top }) => {
      const box = document.getElementById('root').getBoundingClientRect();
      return box.height === height && box.top === top;
    }, expected);
  };
  const shot = async (name, height = scene.height, top = 0) => {
    if (!screenshots) return;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: join(out, `${scene.name}-${name}.png`), clip: { x: 0, y: top, width: scene.width, height }, animations: 'disabled' });
  };
  const withinViewport = async (control, height, top) => {
    const box = await control.boundingBox();
    assert.ok(box && box.y >= top && box.y + box.height <= top + height, `control fits in the visible viewport (${JSON.stringify(box)})`);
  };
  const app = page.locator('.desktop-panel:not([hidden]) > .app');
  const dock = page.locator('.phone-dock');
  const toggle = app.getByRole('button', { name: '入力', exact: true });
  const draft = app.getByRole('textbox', { name: '下書き', exact: true });
  const submit = app.getByRole('button', { name: '送信 ↵', exact: true });
  if (scene.standalone) {
    assert.equal(await page.locator('html').getAttribute('data-ios-standalone'), '');
    await page.addStyleTag({ content: ':root { --safe-top: 62px; --device-safe-bottom: 34px; }' });
    // A Home Screen app can report a shortened layout height as well as a shortened visual viewport.
    await page.evaluate(height => {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
      Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: height });
    }, scene.height - 62);
  }

  await toggle.tap();
  assert.ok(await draft.evaluate(el => el === document.activeElement), 'opening the draft focuses the textarea');
  await viewport(visibleHeight, 0);
  await viewport(visibleHeight, offset);
  assert.equal(await dock.isVisible(), false, 'the dock yields its space to the keyboard');
  await draft.fill('日本語の下書き\n'.repeat(9));
  await withinViewport(draft, visibleHeight, offset);
  await withinViewport(submit, visibleHeight, offset);
  await shot('keyboard', visibleHeight, offset);

  // Closing the system keyboard leaves the draft open. WebKit may still report a stale height and offset.
  await draft.evaluate(el => el.blur());
  await viewport(scene.height - 62, 28, { height: scene.height, top: 0 });
  assert.match(await draft.inputValue(), /^日本語の下書き/);
  assert.equal(await dock.isVisible(), !landscape, 'the dock returns when the keyboard closes in portrait');
  if (!landscape) {
    const toolbar = await dock.getByRole('toolbar').boundingBox();
    const inputBar = await app.locator('.input-bar').boundingBox();
    assert.ok(toolbar.y - (inputBar.y + inputBar.height) <= 5, 'the dock shares the bottom safe area with the workspace');
    const bottomInset = scene.standalone ? 62 : 4;
    assert.ok(Math.abs(scene.height - toolbar.y - toolbar.height - bottomInset) <= 1, 'the dock stays above the reported viewport edge');
  }
  await shot('keyboard-dismissed');
  await toggle.tap();
  await draft.waitFor({ state: 'detached' });
  await viewport(scene.height, 0);
  if (scene.standalone) {
    const toolbar = await dock.getByRole('toolbar').boundingBox();
    assert.ok(Math.abs(scene.height - toolbar.y - toolbar.height - 34) <= 1, 'a recovered viewport releases the extra inset');
  }
  await toggle.tap();
  assert.match(await draft.inputValue(), /^日本語の下書き/);
  await viewport(visibleHeight, offset);
  await draft.fill('日本語を送信');
  await draft.dispatchEvent('compositionstart');
  assert.ok(await submit.isDisabled(), 'IME candidates cannot be submitted');
  await draft.dispatchEvent('compositionend');
  await submit.tap();
  assert.equal(await draft.inputValue(), '');
  assert.ok(terminalInputs.some(input => input.includes('日本語を送信')), 'the draft was sent to the terminal');
  assert.equal(terminalInputs.at(-1), '\r');
  await toggle.tap();
  await viewport(scene.height, 0);

  const sidebar = app.getByRole('complementary', { name: '端末一覧', exact: true });
  const list = page.getByRole('button', { name: '一覧', exact: true });
  await list.tap();
  const bounds = await sidebar.boundingBox();
  assert.ok(bounds && bounds.width > scene.width * 0.9, 'the phone list uses the available width');
  assert.equal(await dock.isVisible(), false, 'the dock is hidden while browsing the list');
  await shot('sidebar');
  const project = sidebar.locator('.group-label').first();
  await project.tap();
  assert.equal(await project.getAttribute('aria-expanded'), 'false', 'a project heading collapses its own rows');
  assert.equal(await app.locator('.sidebar').getAttribute('inert'), null, 'collapsing a project leaves the list open');

  const filter = sidebar.getByRole('textbox', { name: '一覧を絞り込む' });
  await filter.tap();
  await viewport(visibleHeight, offset);
  await withinViewport(filter, visibleHeight, offset);
  await filter.fill('存在しない端末');
  assert.equal(await sidebar.locator('.device-heading').count(), 0, 'unmatched devices are hidden from search');
  assert.ok(await sidebar.getByText(/一致する端末はありません/).isVisible());
  await filter.fill('billing');
  assert.ok(await sidebar.locator('.window-row').count() > 0, 'search opens matching groups');
  await sidebar.locator('.window-label').first().tap();
  await viewport(scene.height, 0);
  await sidebar.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.matches('.sidebar-filter')), false);
  console.log(`phone keyboard and sidebar passed (${scene.name})`);
};
