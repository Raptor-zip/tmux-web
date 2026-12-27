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
  // 変換中に記号を打つと、前の文の確定と記号の変換開始が 1 つのキーで続けて起きる。
  // 間に setTimeout が挟まらない順序を確実に作るため、同じ処理の中でイベントを出す
  const convertThen = (text, symbol) => terminal.evaluate(async (el, { text, symbol }) => {
    const wait = () => new Promise(done => setTimeout(done, 40));
    const key = (keyCode, name) => el.dispatchEvent(new KeyboardEvent('keydown', { key: name, keyCode, bubbles: true, cancelable: true }));
    const fire = (type, data) => el.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    const update = data => { fire('compositionupdate', data); el.value = data; el.dispatchEvent(new InputEvent('input', { data, inputType: 'insertCompositionText', isComposing: true, bubbles: true, composed: true })); };
    key(229, 'Process'); fire('compositionstart', ''); update(text); await wait();
    key(229, 'Process'); fire('compositionend', text); fire('compositionstart', ''); update(symbol); await wait();
    key(229, 'Process');
    fire('compositionend', symbol); await wait();
  }, { text, symbol });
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
    ['変換中に打った句点', () => convertThen('直して', '。'), '直して。'],
    ['変換中に打った句点のあとも普通に打てる', async () => { await convertThen('ああ', '、'); await page.keyboard.type('a'); await direct('。'); }, 'ああ、a。'],
    ['IME を使わない英字と記号', () => page.keyboard.type('aB.?'), 'aB.?'],
    ['記号のあとの Enter', async () => { await direct('。'); await page.keyboard.press('Enter'); }, '。\r'],
  ]) { try { await check(...args); } catch (error) { failures.push(`${args[0]}: ${JSON.stringify(error.actual ?? error.message)}`); } }
  await cdp.detach();
  assert.deepEqual(failures, [], 'IME input reaches the terminal exactly once');
  console.log('terminal IME: direct symbols, compositions and plain keys are sent once');
};
