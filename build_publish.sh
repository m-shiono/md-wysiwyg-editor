#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"

rm -f ./*.vsix
npm version patch --no-git-tag-version

npm run package:vsix
./publish.sh
