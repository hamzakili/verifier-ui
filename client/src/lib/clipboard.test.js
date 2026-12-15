import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyText } from './clipboard.js';

test('copyText writes exactly the given text with the Clipboard API', async () => {
  const written = [];
  const env = { navigator: { clipboard: { writeText: async (t) => written.push(t) } } };
  assert.equal(await copyText('Email Verification – December 14, 2026', env), true);
  assert.equal(await copyText('  sample ', env), true);
  assert.deepEqual(written, ['Email Verification – December 14, 2026', '  sample '], 'no trimming, quoting or extra text');
});

test('copyText falls back to a hidden textarea and cleans it up', async () => {
  const appended = [];
  let copied = null;
  const doc = {
    body: { appendChild: (el) => appended.push(el), removeChild: (el) => appended.splice(appended.indexOf(el), 1) },
    createElement: () => ({ value: '', style: {}, setAttribute() {}, select() {} }),
    execCommand(cmd) {
      copied = cmd === 'copy' ? appended[0].value : null;
      return true;
    },
  };
  const env = { navigator: { clipboard: { writeText: async () => { throw new Error('denied'); } } }, document: doc };
  assert.equal(await copyText('DIMX', env), true);
  assert.equal(copied, 'DIMX');
  assert.equal(appended.length, 0, 'textarea removed');
});

test('copyText reports failure when nothing can copy', async () => {
  assert.equal(await copyText('x', {}), false);
});
