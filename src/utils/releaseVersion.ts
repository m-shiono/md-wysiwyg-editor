/**
 * 公開する版番号の判定。`.github/workflows/release-pr.yml` と `release.yml` から呼ぶ。
 * 版は main の package.json が持ち、版が上がった push を公開する。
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

function parseOrThrow(text: string): Version {
  const version = parse(text);
  if (!version) {
    throw new Error(`package.json の version が X.Y.Z の形ではありません: ${text}`);
  }
  return version;
}

export function nextVersion(current: string, bump: Bump): string {
  const [major, minor, patch] = parseOrThrow(current);
  switch (bump) {
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'major':
      return `${major + 1}.0.0`;
  }
}

export function isNewerVersion(previous: string, current: string): boolean {
  return compare(parseOrThrow(current), parseOrThrow(previous)) > 0;
}
