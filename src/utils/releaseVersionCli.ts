/** 使い方: git tag --list 'v*' | node out/utils/releaseVersionCli.js <patch|minor|major> */
import * as fs from 'fs';
import { isBump, nextVersion } from './releaseVersion';

const bump = process.argv[2] ?? '';
if (!isBump(bump)) {
  throw new Error(`版の上げ方は patch / minor / major で指定してください: ${bump}`);
}
const manifest: unknown = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const current =
  typeof manifest === 'object' && manifest !== null && 'version' in manifest
    ? String(manifest.version)
    : '';
const tags = fs.readFileSync(0, 'utf8').split('\n').filter(Boolean);
process.stdout.write(`${nextVersion(current, tags, bump)}\n`);
