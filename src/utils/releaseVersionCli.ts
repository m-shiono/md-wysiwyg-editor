/**
 * 使い方（package.json のあるディレクトリで実行する）:
 *   node out/utils/releaseVersionCli.js next <patch|minor|major>  次の版を出力する
 *   node out/utils/releaseVersionCli.js released <前の版>          版が上がっていれば現在の版を出力する
 */
import * as fs from 'fs';
import { isBump, isNewerVersion, nextVersion } from './releaseVersion';

const [command = '', argument = ''] = process.argv.slice(2);
const manifest: unknown = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const current =
  typeof manifest === 'object' && manifest !== null && 'version' in manifest
    ? String(manifest.version)
    : '';

if (command === 'next' && isBump(argument)) {
  process.stdout.write(`${nextVersion(current, argument)}\n`);
} else if (command === 'released') {
  if (isNewerVersion(argument, current)) {
    process.stdout.write(`${current}\n`);
  }
} else {
  throw new Error(`引数が不正です: ${command} ${argument}`);
}
