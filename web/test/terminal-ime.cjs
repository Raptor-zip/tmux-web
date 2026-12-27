// 日本語入力（IME）で確定した文字が、端末へ 1 回だけ届くことを確かめる。
// SCREENS=terminal-target TERMINAL_IME_CHECK=1 node web/test/visual-feedback.cjs after
const assert = require('node:assert/strict');

module.exports = async (page, { terminalInputs }) => {
  const cdp = await page.context().newCDPSession(page);
  const terminal = page.locator('.terminal-host:visible .xterm-helper-textarea').first();
  await terminal.focus();
  // Linux の Chrome は、変換を挟まず確定した 1 文字を keydown(229) → keypress → input の順で届ける
  const direct = async text => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', text, key: text });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: text, windowsVirtualKeyCode: 190 });
  };
  const compose = async text => {
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', windowsVirtualKeyCode: 229 });
    await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    await cdp.send('Input.insertText', { text });
  };
  const check = async (label, action, expected) => {
    const from = terminalInputs.length;
    await action();
    await page.waitForTimeout(150);
    assert.equal(terminalInputs.slice(from).join(''), expected, label);
  };
  const failures = [];
  for (const args of [
    ['変換なしの句点', () => direct('。'), '。'],
    ['続けて打った別の記号', async () => { for (const c of '、？　') await direct(c); }, '、？　'],
    ['同じ記号を 2 回打つ', async () => { await direct('。'); await direct('。'); }, '。。'],
    ['変換の確定', () => compose('出てしまったね'), '出てしまったね'],
    ['確定の直後の句点', async () => { await compose('直して'); await direct('。'); }, '直して。'],
    ['IME を使わない英字と記号', () => page.keyboard.type('aB.?'), 'aB.?'],
    ['記号のあとの Enter', async () => { await direct('。'); await page.keyboard.press('Enter'); }, '。\r'],
  ]) { try { await check(...args); } catch (error) { failures.push(`${args[0]}: ${JSON.stringify(error.actual ?? error.message)}`); } }
  await cdp.detach();
  assert.deepEqual(failures, [], 'IME input reaches the terminal exactly once');
  console.log('terminal IME: direct symbols, compositions and plain keys are sent once');
};
