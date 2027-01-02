import * as assert from 'assert';
import { arb, assertProperty } from '../../helpers/pbt';
import { BUMPS, isBump, nextVersion } from '../../../utils/releaseVersion';

suite('release version', () => {
  test('uses package.json when there are no tags', () => {
    assert.strictEqual(nextVersion('0.3.31', [], 'patch'), '0.3.32');
    assert.strictEqual(nextVersion('0.3.31', [], 'minor'), '0.4.0');
    assert.strictEqual(nextVersion('0.3.31', [], 'major'), '1.0.0');
  });

  test('uses the highest release tag by number, not by text', () => {
    const tags = ['v0.3.9', 'v0.3.40', 'v0.3.33'];
    assert.strictEqual(nextVersion('0.3.31', tags, 'patch'), '0.3.41');
  });

  test('ignores tags that are not vX.Y.Z', () => {
    const tags = ['v9', 'v9.0.0-rc.1', '9.0.0', 'nightly', 'v09.0.0'];
    assert.strictEqual(nextVersion('0.3.31', tags, 'patch'), '0.3.32');
  });

  test('rejects an unexpected package.json version and bump name', () => {
    assert.throws(() => nextVersion('1.0', [], 'patch'));
    assert.strictEqual(isBump('premajor'), false);
  });

  test('is always newer than package.json and every tag', () => {
    const part = arb.int(0, 30);
    const rank = (v: string): number => {
      const [major, minor, patch] = v.split('.').map(Number);
      return major * 1_000_000 + minor * 1_000 + patch;
    };
    assertProperty(
      'next version is newer',
      (rng) => {
        const version = (): string => `${part(rng)}.${part(rng)}.${part(rng)}`;
        return {
          current: version(),
          tags: arb.array(() => `v${version()}`, 0, 6)(rng),
          bump: rng.pick(BUMPS),
        };
      },
      ({ current, tags, bump }) => {
        // 縮小で形が崩れた入力は対象外
        if (!isBump(bump) || ![current, ...tags].every((v) => /^v?\d+\.\d+\.\d+$/.test(v))) {
          return;
        }
        const next = rank(nextVersion(current, tags, bump));
        for (const known of [current, ...tags.map((tag) => tag.slice(1))]) {
          assert.ok(next > rank(known), `${known} >= next`);
        }
      },
    );
  });
});
