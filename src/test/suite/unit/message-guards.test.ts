import * as assert from 'assert';
import { arb, assertProperty } from '../../helpers/pbt';
import {
  isWebviewInboundMessage,
  isWebviewOutboundMessage,
} from '../../../webviews/message-guards';

suite('webview message guards', () => {
  test('accepts well-formed messages, with optional fields present or absent', () => {
    assert.ok(isWebviewInboundMessage({ type: 'ready' }));
    assert.ok(isWebviewInboundMessage({ type: 'update', docJson: '{}' }));
    assert.ok(
      isWebviewInboundMessage({
        type: 'updateRaw',
        markdown: '# a',
        epoch: 1,
        selectionAfter: { raw: { start: 0, end: 2 } },
      }),
    );
    assert.ok(isWebviewOutboundMessage({ type: 'openFind', showReplace: true }));
  });

  test('rejects unknown types, missing fields and wrong field types', () => {
    for (const raw of [
      null,
      'ready',
      [],
      { type: 'nope' },
      { type: 'toString' },
      { type: 'update' },
      { type: 'update', docJson: 1 },
      { type: 'setMode', editorMode: 'source' },
      { type: 'checkTableLimits', rows: Number.NaN, cols: 1 },
      { type: 'update', docJson: '{}', selectionBefore: { raw: { start: '0', end: 1 } } },
    ]) {
      assert.strictEqual(isWebviewInboundMessage(raw), false, JSON.stringify(raw));
    }
    assert.strictEqual(isWebviewOutboundMessage({ type: 'readonlyChanged' }), false);
  });

  test('a string field never accepts a non-string', () => {
    assertProperty('non-string href is rejected', arb.int(-1000, 1000), (value) => {
      assert.strictEqual(isWebviewInboundMessage({ type: 'openLink', href: value }), false);
    });
  });
});
