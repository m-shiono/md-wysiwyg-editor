import * as assert from 'assert';
import { arb, assertProperty } from '../../helpers/pbt';
import { BUMPS, isBump, isNewerVersion, nextVersion } from '../../../utils/releaseVersion';

suite('release version', () => {
  test('bumps the package.json version', () => {
    assert.strictEqual(nextVersion('0.3.31', 'patch'), '0.3.32');
    assert.strictEqual(nextVersion('0.3.31', 'minor'), '0.4.0');
    assert.strictEqual(nextVersion('0.3.31', 'major'), '1.0.0');
  });

  test('releases only when the version goes up, compared as numbers', () => {
    assert.strictEqual(isNewerVersion('0.3.9', '0.3.10'), true);
    assert.strictEqual(isNewerVersion('0.3.31', '0.3.31'), false);
    assert.strictEqual(isNewerVersion('0.4.0', '0.3.99'), false);
  });

  test('rejects an unexpected version and bump name', () => {
    assert.throws(() => nextVersion('1.0', 'patch'));
    assert.throws(() => isNewerVersion('1.0.0', '1.0.1-rc.1'));
    assert.strictEqual(isBump('premajor'), false);
  });

  test('a bumped version is always released', () => {
    assertProperty(
      'next version is newer',
      (rng) => {
        const part = arb.int(0, 30);
        return { current: `${part(rng)}.${part(rng)}.${part(rng)}`, bump: rng.pick(BUMPS) };
      },
      ({ current, bump }) => {
        // 縮小で形が崩れた入力は対象外
        if (!isBump(bump) || !/^\d+\.\d+\.\d+$/.test(current)) {
          return;
        }
        assert.ok(isNewerVersion(current, nextVersion(current, bump)));
      },
    );
  });
});
