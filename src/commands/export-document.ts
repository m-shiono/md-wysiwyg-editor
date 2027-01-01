import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as child_process from 'child_process';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkRehype from 'remark-rehype';
import rehypeRaw from 'rehype-raw';
import rehypeStringify from 'rehype-stringify';
import { isMarpDocument } from '../utils/is-marp-document';
import { splitYamlFrontmatter } from '../utils/yaml-frontmatter';
import { decodeBasicHtmlEntities, escapeHtml, sanitizeExportHtml } from '../utils/sanitize';
import { hasAllowedDisplayImageExtension } from '../utils/image-numbering';
import { extractOutlineHeadings } from '../utils/editor-assist';
import type { MarkdownEditorProvider } from '../providers/markdown-editor-provider';
import { getMarkdownEditorProvider } from '../utils/extension-hooks';
import { logError } from '../utils/logger';

const STANDALONE_HTML_CSS = `
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  font-size: 16px;
  line-height: 1.6;
  color: #24292f;
  background-color: #ffffff;
  max-width: 900px;
  margin: 0 auto;
  padding: 40px 20px;
}
@media (prefers-color-scheme: dark) {
  body {
    color: #c9d1d9;
    background-color: #0d1117;
  }
}
h1, h2, h3, h4, h5, h6 {
  margin-top: 24px;
  margin-bottom: 16px;
  font-weight: 600;
  line-height: 1.25;
}
h1 { font-size: 2em; border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
h2 { font-size: 1.5em; border-bottom: 1px solid #d0d7de; padding-bottom: 0.3em; }
p, ul, ol, table, pre, blockquote {
  margin-top: 0;
  margin-bottom: 16px;
}
table {
  border-collapse: collapse;
  width: 100%;
  overflow: auto;
}
table th, table td {
  padding: 6px 13px;
  border: 1px solid #d0d7de;
}
table tr:nth-child(2n) {
  background-color: #f6f8fa;
}
@media (prefers-color-scheme: dark) {
  table tr:nth-child(2n) {
    background-color: #161b22;
  }
}
code {
  padding: 0.2em 0.4em;
  font-size: 85%;
  background-color: rgba(175, 184, 193, 0.2);
  border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
}
pre {
  padding: 16px;
  overflow: auto;
  font-size: 85%;
  line-height: 1.45;
  background-color: #f6f8fa;
  border-radius: 6px;
}
pre code {
  background-color: transparent;
  padding: 0;
}
blockquote {
  padding: 0 1em;
  color: #57606a;
  border-left: 0.25em solid #d0d7de;
}
img {
  max-width: 100%;
  box-sizing: content-box;
}
`;

/**
 * Converts a markdown string into standalone HTML with embedded styles and Base64 images.
 */
export async function convertMarkdownToStandaloneHtml(
  markdown: string,
  baseDir: string,
): Promise<string> {
  const { frontmatterBody, body } = splitYamlFrontmatter(markdown);

  // Convert markdown body (excluding YAML frontmatter) to HTML body via unified pipeline
  const file = await unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeStringify)
    .process(body);

  let htmlBody = sanitizeExportHtml(String(file));

  // Replace local relative image sources with Base64 data URIs
  // Supports both double and single quotes, and URL-encoded file paths (e.g. %20 for spaces)
  const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
  const MAX_TOTAL_INLINE_IMAGE_BYTES = 50 * 1024 * 1024;
  const imageDataUriCache = new Map<string, string>();
  let totalInlinedBytes = 0;
  let cachedRealBase: string | null = null;
  const imgRegex = /<img\s+(?:[^>]*?\s)?src=(["'])([^"']+)\1[^>]*>/gi;
  htmlBody = htmlBody.replace(imgRegex, (originalTag: string, quote: string, src: string) => {
    const lowerSrc = src.trim().toLowerCase();
    if (
      lowerSrc.startsWith('data:') ||
      lowerSrc.startsWith('http://') ||
      lowerSrc.startsWith('https://') ||
      lowerSrc.startsWith('//')
    ) {
      return originalTag;
    }
    try {
      const entityDecoded = decodeBasicHtmlEntities(src);
      const rawPath = entityDecoded.split('?')[0].split('#')[0];
      let cleanSrc = rawPath;
      try {
        cleanSrc = decodeURIComponent(rawPath);
      } catch {
        // Keep raw path on malformed percent-encoding
      }
      const ext = path.extname(cleanSrc).toLowerCase().replace('.', '');
      if (baseDir && hasAllowedDisplayImageExtension(cleanSrc)) {
        const fullPath = path.resolve(baseDir, cleanSrc);
        const rel = path.relative(baseDir, fullPath);
        if (
          rel !== '..' &&
          !rel.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(rel) &&
          fs.existsSync(fullPath)
        ) {
          if (cachedRealBase === null) {
            cachedRealBase = fs.realpathSync(baseDir);
          }
          const realFull = fs.realpathSync(fullPath);
          const realRel = path.relative(cachedRealBase, realFull);
          if (
            realRel === '..' ||
            realRel.startsWith(`..${path.sep}`) ||
            path.isAbsolute(realRel) ||
            !hasAllowedDisplayImageExtension(realFull)
          ) {
            return originalTag;
          }
          let dataUri = imageDataUriCache.get(realFull);
          if (!dataUri) {
            const stat = fs.statSync(realFull);
            if (
              !stat.isFile() ||
              stat.size > MAX_INLINE_IMAGE_BYTES ||
              totalInlinedBytes + stat.size > MAX_TOTAL_INLINE_IMAGE_BYTES
            ) {
              return originalTag;
            }
            const mime =
              ext === 'svg'
                ? 'image/svg+xml'
                : ext === 'jpg'
                  ? 'image/jpeg'
                  : ext === 'ico'
                    ? 'image/x-icon'
                    : `image/${ext}`;
            const b64 = fs.readFileSync(realFull).toString('base64');
            dataUri = `data:${mime};base64,${b64}`;
            imageDataUriCache.set(realFull, dataUri);
            totalInlinedBytes += stat.size;
          }
          const targetToken = `src=${quote}${src}${quote}`;
          const lowerTag = originalTag.toLowerCase();
          const idx = lowerTag.indexOf(targetToken.toLowerCase());
          if (idx > 0 && /\s/.test(originalTag[idx - 1])) {
            return (
              originalTag.slice(0, idx) +
              `src=${quote}${dataUri}${quote}` +
              originalTag.slice(idx + targetToken.length)
            );
          }
        }
      }
    } catch (err) {
      logError(`Failed to inline image ${src}: ${err}`);
    }
    return originalTag;
  });

  // Extract first real H1 heading (ignoring fenced code blocks / frontmatter), else frontmatter `title`, else fallback
  const h1Heading = extractOutlineHeadings(markdown).find((h) => h.level === 1);
  let rawTitle = h1Heading ? h1Heading.text.trim() : '';
  if (!rawTitle && frontmatterBody !== null) {
    const fmTitleMatch = frontmatterBody.match(/^\s*title\s*:\s*(.+)$/im);
    if (fmTitleMatch) {
      rawTitle = fmTitleMatch[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    }
  }
  const title = escapeHtml(rawTitle || 'Document Export');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data: https: http:;">
  <title>${title}</title>
  <style>
${STANDALONE_HTML_CSS}
  </style>
</head>
<body>
${htmlBody}
</body>
</html>`;
}

/**
 * Retrieves the latest document text, preferring open Custom Editor / TextDocument buffers.
 */
export async function getDocumentText(
  targetUri: vscode.Uri,
  provider?: MarkdownEditorProvider,
): Promise<string> {
  const customDoc =
    provider?.getOpenDocument(targetUri) ?? getMarkdownEditorProvider()?.getOpenDocument(targetUri);
  if (customDoc) {
    return customDoc.markdownText;
  }
  const openDoc = vscode.workspace.textDocuments?.find(
    (d) => d.uri.toString() === targetUri.toString(),
  );
  if (openDoc) {
    return openDoc.getText();
  }
  const rawBytes = await vscode.workspace.fs.readFile(targetUri);
  return Buffer.from(rawBytes).toString('utf-8');
}

/**
 * Checks if a command is available on system PATH (shell: false, timeout-guarded).
 */
export function checkCommandAvailable(
  command: string,
  args: string[] = ['--version'],
  timeoutMs = 10000,
): Promise<boolean> {
  return runSpawnCommand(command, args, command, timeoutMs, false).then(
    () => true,
    () => false,
  );
}

type CliInvocation = {
  command: string;
  prefixArgs: string[];
  source: 'local' | 'path' | 'npx';
};

function isWorkspaceTrusted(): boolean {
  return vscode.workspace.isTrusted !== false;
}

function getLocalSearchRoots(context: vscode.ExtensionContext): string[] {
  const roots: string[] = [];
  if (isWorkspaceTrusted()) {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme === 'file' && folder.uri.fsPath) {
        roots.push(folder.uri.fsPath);
      }
    }
  }
  if (context.extensionPath) {
    roots.push(context.extensionPath);
  }
  return roots;
}

function resolveMarpCliPackageEntry(root: string): string | undefined {
  const pkgDir = path.join(root, 'node_modules', '@marp-team', 'marp-cli');
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return undefined;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const binRel =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin && typeof pkg.bin === 'object'
          ? (pkg.bin.marp ?? Object.values(pkg.bin)[0])
          : undefined;
    if (typeof binRel !== 'string' || !binRel) {
      return undefined;
    }
    const entryPath = path.resolve(pkgDir, binRel);
    const rel = path.relative(pkgDir, entryPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return undefined;
    }
    if (fs.existsSync(entryPath)) {
      return entryPath;
    }
  } catch {
    /* ignore malformed package.json */
  }
  return undefined;
}

function findLocalMarpInvocation(context: vscode.ExtensionContext): CliInvocation | undefined {
  for (const root of getLocalSearchRoots(context)) {
    // Resolve @marp-team/marp-cli JS entry via process.execPath on both win32 and POSIX
    // to avoid spawning marp.cmd with shell: false (EINVAL on Windows).
    const pkgEntry = resolveMarpCliPackageEntry(root);
    if (pkgEntry) {
      return { command: process.execPath, prefixArgs: [pkgEntry], source: 'local' };
    }
    const localBin = path.join(root, 'node_modules', '.bin', 'marp');
    if (fs.existsSync(localBin) && fs.statSync(localBin).isFile()) {
      try {
        const head = fs.readFileSync(localBin, 'utf8').slice(0, 128);
        if (/^#!.*\bnode\b/.test(head)) {
          return { command: process.execPath, prefixArgs: [localBin], source: 'local' };
        }
      } catch {
        /* fallback below on POSIX */
      }
      if (process.platform !== 'win32') {
        return { command: localBin, prefixArgs: [], source: 'local' };
      }
    }
  }
  return undefined;
}

async function resolveMarpCliCommand(
  context: vscode.ExtensionContext,
): Promise<CliInvocation | undefined> {
  const localInvocation = findLocalMarpInvocation(context);
  if (localInvocation) {
    return localInvocation;
  }
  if (await checkCommandAvailable('marp', ['--version'])) {
    return { command: 'marp', prefixArgs: [], source: 'path' };
  }
  if (await checkCommandAvailable('npx', ['-y', '@marp-team/marp-cli', '--version'], 12000)) {
    return { command: 'npx', prefixArgs: ['-y', '@marp-team/marp-cli'], source: 'npx' };
  }
  return undefined;
}

function getDefaultExportUri(targetUri: vscode.Uri, ext: string): vscode.Uri {
  const basePath = (targetUri.path || targetUri.fsPath).replace(/\.md$/i, '') + ext;
  if (targetUri.scheme === 'untitled') {
    return vscode.Uri.file(path.posix.basename(basePath));
  }
  return targetUri.with({ path: basePath });
}

function getDocumentBaseDir(targetUri: vscode.Uri): string {
  return targetUri.scheme === 'file' ? path.dirname(targetUri.fsPath) : '';
}

async function ensureCleanForExport(
  targetUri: vscode.Uri,
  provider: MarkdownEditorProvider,
): Promise<boolean> {
  const customDoc = provider.getOpenDocument(targetUri);
  const textDoc = vscode.workspace.textDocuments?.find(
    (d) => d.uri.toString() === targetUri.toString(),
  );
  if (customDoc?.isRawParseFailed) {
    void vscode.window.showErrorMessage(
      'Raw Markdown parse failed. Fix syntax errors before saving or exporting.',
    );
    return false;
  }
  const isDirty = Boolean(customDoc?.isDirty || textDoc?.isDirty);
  if (!isDirty) {
    return true;
  }
  const choice = await vscode.window.showWarningMessage(
    'Document has unsaved changes. Save before exporting?',
    { modal: true },
    'Save',
    'Cancel',
  );
  if (choice !== 'Save') {
    return false;
  }
  try {
    if (customDoc?.isDirty) {
      await provider.saveDocument(customDoc);
    }
    if (textDoc?.isDirty) {
      await textDoc.save();
    }
    return true;
  } catch (err) {
    logError(`Save before export failed: ${err}`);
    void vscode.window.showErrorMessage(`Failed to save before export: ${err}`);
    return false;
  }
}

const MAX_CAPTURED_STDERR = 8192;

function runSpawnCommand(
  command: string,
  args: string[],
  label: string,
  timeoutMs = 30000,
  captureStderr = true,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const proc = child_process.spawn(command, args, {
      shell: false,
      stdio: captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore',
    });
    let stderr = '';
    if (captureStderr) {
      proc.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderr.length < MAX_CAPTURED_STDERR) {
          stderr += chunk.toString().slice(0, MAX_CAPTURED_STDERR - stderr.length);
        }
      });
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          proc.kill();
        } catch {
          /* ignore */
        }
        reject(new Error(`${label} timed out after ${timeoutMs}ms (network/offline or CLI hung).`));
      }
    }, timeoutMs);
    proc.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
        reject(new Error(`${label} exited with code ${code}${detail}`));
      }
    });
    proc.on('error', (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runCliFileExport(options: {
  command: string;
  args: (outputPath: string) => string[];
  cliLabel: string;
  targetUri: vscode.Uri;
  format: string;
  ext: string;
  filterLabel: string;
  progressTitle: string;
  failureSuffix?: string;
}): Promise<void> {
  const defaultUri = getDefaultExportUri(options.targetUri, options.ext);
  const saveUri = await vscode.window.showSaveDialog({
    defaultUri,
    filters: { [options.filterLabel]: [options.ext.slice(1)] },
    saveLabel: `Export ${options.format}`,
  });
  if (!saveUri) {
    return;
  }
  if (saveUri.scheme !== 'file') {
    void vscode.window.showWarningMessage(`Save ${options.format} to a local file path.`);
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: options.progressTitle },
      async () => {
        await runSpawnCommand(options.command, options.args(saveUri.fsPath), options.cliLabel);
        void vscode.window.showInformationMessage(
          `Exported ${options.format}: ${path.basename(saveUri.fsPath)}`,
        );
      },
    );
  } catch (err) {
    logError(`${options.cliLabel} ${options.format} export failed: ${err}`);
    const errText = String(err).replace(/\.$/, '');
    const suffix = options.failureSuffix ? `. ${options.failureSuffix}` : '';
    void vscode.window.showErrorMessage(`Export ${options.format} failed: ${errText}${suffix}`);
  }
}

async function runMarpCliExport(
  marpCli: CliInvocation,
  targetUri: vscode.Uri,
  format: 'PDF' | 'PPTX',
  flag: '--pdf' | '--pptx',
  ext: '.pdf' | '.pptx',
  filterLabel: string,
): Promise<void> {
  await runCliFileExport({
    command: marpCli.command,
    args: (outPath) => [
      ...marpCli.prefixArgs,
      '--no-config-file',
      targetUri.fsPath,
      flag,
      '-o',
      outPath,
    ],
    cliLabel: 'Marp CLI',
    targetUri,
    format,
    ext,
    filterLabel,
    progressTitle: `Exporting Marp ${format}...`,
    failureSuffix: 'If offline, install @marp-team/marp-cli locally.',
  });
}

export function registerExportCommands(
  context: vscode.ExtensionContext,
  provider: MarkdownEditorProvider,
): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];

  const getTargetUri = (uri?: vscode.Uri): vscode.Uri | undefined => {
    return uri ?? provider.getActiveUri() ?? vscode.window.activeTextEditor?.document.uri;
  };

  const prepareExportTarget = async (uri?: vscode.Uri): Promise<vscode.Uri | undefined> => {
    const targetUri = getTargetUri(uri);
    if (!targetUri) {
      void vscode.window.showWarningMessage('Open a Markdown file first to export.');
      return undefined;
    }
    if (!(await ensureCleanForExport(targetUri, provider))) {
      return undefined;
    }
    return targetUri;
  };

  // Main Export Menu
  disposables.push(
    vscode.commands.registerCommand('md-wysiwyg-editor.exportDocument', async (uri?: vscode.Uri) => {
      const targetUri = getTargetUri(uri);
      if (!targetUri) {
        void vscode.window.showWarningMessage('Open a Markdown file first to export.');
        return;
      }

      const options: Array<vscode.QuickPickItem & { command: string }> = [
        {
          label: '$(file-code) HTML',
          description: 'Standalone HTML with embedded styles and images',
          detail: 'No external tools required. Ideal for sharing and browser viewing.',
          command: 'md-wysiwyg-editor.exportHtml',
        },
        {
          label: '$(file-pdf) PDF',
          description: 'PDF document via browser print or Marp CLI',
          detail: 'High fidelity printable layout.',
          command: 'md-wysiwyg-editor.exportPdf',
        },
        {
          label: '$(file-text) DOCX (Word)',
          description: 'Microsoft Word document via Pandoc',
          detail: 'Requires Pandoc installed on your system.',
          command: 'md-wysiwyg-editor.exportDocx',
        },
        {
          label: '$(play) PPTX (PowerPoint)',
          description: 'PowerPoint presentation via Marp',
          detail: 'For Marp slide documents only (with marp: true).',
          command: 'md-wysiwyg-editor.exportPptx',
        },
      ];

      const selected = await vscode.window.showQuickPick(options, {
        placeHolder: 'Select export format for current document',
      });

      if (!selected) {
        return;
      }

      await vscode.commands.executeCommand(selected.command, targetUri);
    }),
  );

  // 1. Export HTML
  disposables.push(
    vscode.commands.registerCommand('md-wysiwyg-editor.exportHtml', async (uri?: vscode.Uri) => {
      const targetUri = await prepareExportTarget(uri);
      if (!targetUri) {
        return;
      }

      const defaultUri = getDefaultExportUri(targetUri, '.html');
      const saveUri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: { 'HTML Document': ['html', 'htm'] },
        saveLabel: 'Export HTML',
      });

      if (!saveUri) {
        return;
      }

      try {
        const text = await getDocumentText(targetUri, provider);
        const baseDir = getDocumentBaseDir(targetUri);
        const html = await convertMarkdownToStandaloneHtml(text, baseDir);

        await vscode.workspace.fs.writeFile(saveUri, Buffer.from(html, 'utf-8'));
        const label = path.posix.basename(saveUri.path || saveUri.fsPath);
        const action = await vscode.window.showInformationMessage(
          `Exported HTML: ${label}`,
          'Open in Browser',
        );
        if (action === 'Open in Browser') {
          void vscode.env.openExternal(saveUri);
        }
      } catch (err) {
        logError(`Failed to export HTML: ${err}`);
        void vscode.window.showErrorMessage(`Export HTML failed: ${err}`);
      }
    }),
  );

  // 2. Export PDF
  disposables.push(
    vscode.commands.registerCommand('md-wysiwyg-editor.exportPdf', async (uri?: vscode.Uri) => {
      const targetUri = await prepareExportTarget(uri);
      if (!targetUri) {
        return;
      }

      // Check if Marp document
      const text = await getDocumentText(targetUri, provider);

      if (isMarpDocument(text) && targetUri.scheme === 'file' && isWorkspaceTrusted()) {
        const marpCli = await resolveMarpCliCommand(context);
        if (marpCli) {
          await runMarpCliExport(marpCli, targetUri, 'PDF', '--pdf', '.pdf', 'PDF Document');
          return;
        }
      }

      // Fallback: Generate standalone HTML in an exclusive OS temp dir (0700 / 0600) and open for printing
      try {
        const baseDir = getDocumentBaseDir(targetUri);
        const html = await convertMarkdownToStandaloneHtml(text, baseDir);
        const rawBaseName = path
          .basename(targetUri.fsPath || targetUri.path || 'document.md')
          .replace(/\.md$/i, '');
        const safeBaseName = rawBaseName.replace(/[^A-Za-z0-9._-]/g, '_') || 'document';
        const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'md-wysiwyg-print-'));
        const tempHtmlPath = path.join(tempDir, `${safeBaseName}.html`);
        await fs.promises.writeFile(tempHtmlPath, html, {
          encoding: 'utf-8',
          mode: 0o600,
          flag: 'wx',
        });

        void vscode.env.openExternal(vscode.Uri.file(tempHtmlPath));
        void vscode.window.showInformationMessage(
          'Print document opened in browser. Use File > Print (Cmd+P / Ctrl+P) and select "Save as PDF".',
        );
      } catch (err) {
        logError(`Failed to prepare print document: ${err}`);
        void vscode.window.showErrorMessage(`Print export failed: ${err}`);
      }
    }),
  );

  // 3. Export DOCX
  disposables.push(
    vscode.commands.registerCommand('md-wysiwyg-editor.exportDocx', async (uri?: vscode.Uri) => {
      const targetUri = await prepareExportTarget(uri);
      if (!targetUri) {
        return;
      }

      if (targetUri.scheme !== 'file') {
        void vscode.window.showWarningMessage('Save document to local disk before exporting to DOCX.');
        return;
      }

      if (!isWorkspaceTrusted()) {
        void vscode.window.showWarningMessage(
          'External CLI export is disabled in untrusted workspaces. Trust this workspace to export DOCX.',
        );
        return;
      }

      const hasPandoc = await checkCommandAvailable('pandoc', ['--version']);
      if (!hasPandoc) {
        const installAction = await vscode.window.showWarningMessage(
          'Pandoc is required to export to DOCX. Please install Pandoc on your system.',
          'Visit Pandoc Website',
        );
        if (installAction === 'Visit Pandoc Website') {
          void vscode.env.openExternal(vscode.Uri.parse('https://pandoc.org/installing.html'));
        }
        return;
      }

      await runCliFileExport({
        command: 'pandoc',
        args: (outPath) => [targetUri.fsPath, '-f', 'markdown', '-t', 'docx', '-o', outPath],
        cliLabel: 'Pandoc',
        targetUri,
        format: 'DOCX',
        ext: '.docx',
        filterLabel: 'Word Document',
        progressTitle: 'Exporting DOCX via Pandoc...',
      });
    }),
  );

  // 4. Export PPTX
  disposables.push(
    vscode.commands.registerCommand('md-wysiwyg-editor.exportPptx', async (uri?: vscode.Uri) => {
      const targetUri = await prepareExportTarget(uri);
      if (!targetUri) {
        return;
      }

      const text = await getDocumentText(targetUri, provider);

      if (!isMarpDocument(text)) {
        void vscode.window.showInformationMessage(
          'PPTX export is available for Marp slide documents only (documents starting with "marp: true" frontmatter).',
        );
        return;
      }

      if (targetUri.scheme !== 'file') {
        void vscode.window.showWarningMessage('Save document to local disk before exporting to PPTX.');
        return;
      }

      if (!isWorkspaceTrusted()) {
        void vscode.window.showWarningMessage(
          'External CLI export is disabled in untrusted workspaces. Trust this workspace to export PPTX.',
        );
        return;
      }

      const marpCli = await resolveMarpCliCommand(context);
      if (!marpCli) {
        void vscode.window.showErrorMessage(
          'Marp CLI is not installed locally and npx is unavailable (offline). Install @marp-team/marp-cli to export PPTX.',
        );
        return;
      }

      await runMarpCliExport(
        marpCli,
        targetUri,
        'PPTX',
        '--pptx',
        '.pptx',
        'PowerPoint Presentation',
      );
    }),
  );

  return disposables;
}
