/**
 * 公開する版番号の決定。`.github/workflows/release.yml` から呼ぶ。
 * main の package.json は公開のたびには更新しないので、公開済みの版は `v*` タグが持つ。
 */
export const BUMPS = ['patch', 'minor', 'major'] as const;
export type Bump = (typeof BUMPS)[number];

type Version = readonly [number, number, number];

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function parse(text: string): Version | undefined {
  const match = VERSION.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function isBump(value: string): value is Bump {
  return (BUMPS as readonly string[]).includes(value);
}

/** package.json の版と `vX.Y.Z` タグの大きい方を基準に、次の版を返す。他の形のタグは無視する。 */
export function nextVersion(packageVersion: string, tags: readonly string[], bump: Bump): string {
  let base = parse(packageVersion);
  if (!base) {
    throw new Error(`package.json の version が X.Y.Z の形ではありません: ${packageVersion}`);
  }
  for (const tag of tags) {
    const version = tag.startsWith('v') ? parse(tag.slice(1)) : undefined;
    if (version && compare(version, base) > 0) {
      base = version;
    }
  }
  const [major, minor, patch] = base;
  switch (bump) {
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'major':
      return `${major + 1}.0.0`;
  }
}
