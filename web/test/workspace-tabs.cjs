const assert = require('node:assert/strict');
const { join } = require('node:path');

/**
 * WORKSPACE_TABS_CHECK：上バーのワークスペースタブ。
 * ガラスのレンズは移動中にタブ列より大きくなるが、スクロールバーを出さず、列の高さも縦位置も変えない。
 * タブがあふれたときは縦ホイールで横に送れる。
 */
module.exports = async function checkWorkspaceTabs(page, { scene, out, screenshots }) {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const list = page.getByRole('tablist', { name: 'ワークスペース', exact: true });
  const add = page.getByRole('button', { name: '新しいワークスペース', exact: true });
  const tabs = list.getByRole('tab');
  const shot = async name => { if (screenshots) await page.screenshot({ path: join(out, `${scene.name}-${name}.png`) }); };
  while (await tabs.count() < 3) await add.click();
  await page.waitForTimeout(1200);

  // 切り替えのあいだ、毎フレーム測る
  const watch = target => list.evaluate((el, index) => new Promise(done => {
    const seen = { moving: false, barX: 0, barY: 0, scrollTop: 0, heights: [] };
    const end = performance.now() + 1500;
    const frame = () => {
      seen.moving ||= el.hasAttribute('data-glass-moving');
      seen.barX = Math.max(seen.barX, el.offsetHeight - el.clientHeight);
      seen.barY = Math.max(seen.barY, el.offsetWidth - el.clientWidth);
      seen.scrollTop = Math.max(seen.scrollTop, el.scrollTop);
      if (!seen.heights.includes(el.clientHeight)) seen.heights.push(el.clientHeight);
      if (performance.now() < end) requestAnimationFrame(frame); else done(seen);
    };
    el.querySelectorAll('[role="tab"]')[index].click();
    requestAnimationFrame(frame);
  }), target);
  const box = await list.boundingBox();
  for (const target of [0, 2]) {
    const pending = watch(target);
    await page.mouse.move(box.x + 20, box.y + box.height / 2);
    await page.mouse.wheel(0, 30);
    await page.waitForTimeout(150);
    await shot(`workspace-tabs-moving-${target}`);
    const seen = await pending;
    console.log('workspace tabs', target, JSON.stringify(seen));
    assert.ok(seen.moving, 'the lens travels in this check');
    assert.deepEqual([seen.barX, seen.barY], [0, 0], 'no scrollbar while the lens travels');
    assert.equal(seen.scrollTop, 0, 'the tabs do not scroll vertically');
    assert.equal(seen.heights.length, 1, 'the row keeps its height');
  }

  // あふれるまで増やす
  for (let i = 0; i < 12; i++) await add.click();
  await page.waitForTimeout(1200);
  const overflow = await list.evaluate(el => ({ bar: el.offsetHeight - el.clientHeight, hidden: el.scrollWidth - el.clientWidth, left: el.scrollLeft }));
  assert.ok(overflow.hidden > 100 && overflow.left > 100, `the last workspace is scrolled into view (${JSON.stringify(overflow)})`);
  assert.equal(overflow.bar, 0, 'no scrollbar when the tabs overflow');
  await shot('workspace-tabs-overflow');
  const wide = await list.boundingBox();
  await page.mouse.move(wide.x + wide.width / 2, wide.y + wide.height / 2);
  await page.mouse.wheel(0, -100);
  await page.waitForTimeout(300);
  assert.ok(await list.evaluate(el => el.scrollLeft) < overflow.left, 'a vertical wheel scrolls the tabs sideways');
};
