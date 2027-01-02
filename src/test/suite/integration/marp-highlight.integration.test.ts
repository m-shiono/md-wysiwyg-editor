import * as assert from 'assert';
import * as vscode from 'vscode';
import { renderMarpPreviewFragment } from '../../../utils/marp-render';

suite('Marp code highlighting in the extension host', () => {
  test('renders highlighted code on the Node.js bundled with VS Code', async () => {
    const ext = vscode.extensions.getExtension('mshiono.vsc-md-editor');
    assert.ok(ext);
    await ext.activate();
    console.log(`VS Code ${vscode.version}, Node.js ${process.versions.node}`);

    const html = renderMarpPreviewFragment(
      '---\nmarp: true\n---\n\n```js\nconst answer = 42;\n```\n',
    );

    assert.ok(html);
    assert.ok(html.includes('class="hljs-keyword"'));
    assert.ok(html.includes('class="hljs-number"'));
  });
});
