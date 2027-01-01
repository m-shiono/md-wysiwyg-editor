import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { arb, assertProperty } from '../../helpers/pbt';
import { parseMarkdown, serializeMarkdown } from '../../../serializers/markdown-serializer';

// 期待値を作り直すときは UPDATE_GOLDEN=1 npm run test:unit を実行し、差分を確認する。
const GOLDEN_DIR = path.resolve(process.cwd(), 'src/test/golden');
const roundTrip = (markdown: string): string => serializeMarkdown(parseMarkdown(markdown));

/** Markdown の記号を組み合わせる。壊れた構文も作れるように断片にしてある。 */
const FRAGMENTS = [
  ...['a', ' ', '  ', '\t', '\n', '\n\n', '# ', '- ', '- [ ] ', '1. ', '3. ', '> '],
  ...['*', '**', '_', '~~', '`', '```', '|', '---', '\\', '[', ']', '(', ')', '<', '>'],
  ...['<br>', '<u>', '</u>', '<!--', '-->', '<table>', '<img src="x.png">'],
  ...['!', '^', ':', '&amp;', 'http://e.com', '[^1]', '[!NOTE]', '"', '+', '=', '#', '.', '@'],
];

suite('markdown golden and fuzz', () => {
  for (const name of fs.readdirSync(GOLDEN_DIR).filter((f) => f.endsWith('.input.md'))) {
    test(`golden: ${name}`, () => {
      const input = fs.readFileSync(path.join(GOLDEN_DIR, name), 'utf8');
      const expectedPath = path.join(GOLDEN_DIR, name.replace('.input.', '.expected.'));
      const actual = roundTrip(input);
      if (process.env.UPDATE_GOLDEN) {
        fs.writeFileSync(expectedPath, actual);
      }
      assert.strictEqual(actual, fs.readFileSync(expectedPath, 'utf8'));
      assert.strictEqual(roundTrip(actual), actual, 'saving again must not change the file');
    });
  }

  test('fuzz: saving never throws and settles by the second save', () => {
    assertProperty(
      'round trip settles',
      arb.array(arb.oneOf(FRAGMENTS), 1, 14),
      (fragments) => {
        const second = roundTrip(roundTrip(fragments.join('')));
        assert.strictEqual(roundTrip(second), second);
      },
      { runs: 1500 },
    );
  });
});
