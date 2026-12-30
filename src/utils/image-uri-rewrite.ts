import * as path from 'path';
import * as vscode from 'vscode';
import { hasAllowedDisplayImageExtension } from './image-numbering';

export type MdFileUri = {
  fsPath: string;
  scheme?: string;
  authority?: string;
  path?: string;
  toString(): string;
};
export type WebviewUriResolver = {
  asWebviewUri: (uri: MdFileUri) => { toString(): string };
};

function normalizePosixDirPath(p: string): string {
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isPathWithinRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizePosixDirPath(targetPath);
  const normRoot = normalizePosixDirPath(rootPath);
  if (normRoot === '/') {
    return normTarget.startsWith('/');
  }
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function toVscodeUri(mdUri: MdFileUri): vscode.Uri | undefined {
  if (
    typeof (mdUri as vscode.Uri).with === 'function' &&
    typeof mdUri.scheme === 'string' &&
    typeof mdUri.path === 'string'
  ) {
    return mdUri as vscode.Uri;
  }
  const mdUriStr = mdUri.toString();
  if (/^[a-z][a-z0-9+.-]*:/i.test(mdUriStr)) {
    return vscode.Uri.parse(mdUriStr);
  }
  return undefined;
}

/**
 * Return allowed local resource root URIs for displaying images referenced by a Markdown document.
 * - Workspace document: enclosing WorkspaceFolder root (longest match, same scheme/authority)
 * - Standalone document outside workspace: document's parent directory
 * - `untitled:` document: empty array
 */
export function getAllowedImageRoots(documentUri: vscode.Uri): vscode.Uri[] {
  if (documentUri.scheme === 'untitled') {
    return [];
  }
  const docPath = normalizePosixDirPath(documentUri.path);
  const folders = vscode.workspace.workspaceFolders ?? [];
  let bestMatch: vscode.Uri | undefined;
  let bestMatchLen = -1;
  for (const folder of folders) {
    if (
      folder.uri.scheme !== documentUri.scheme ||
      folder.uri.authority !== documentUri.authority
    ) {
      continue;
    }
    const rootPath = normalizePosixDirPath(folder.uri.path);
    if (isPathWithinRoot(docPath, rootPath) && rootPath.length > bestMatchLen) {
      bestMatch = folder.uri;
      bestMatchLen = rootPath.length;
    }
  }
  if (bestMatch) {
    return [bestMatch];
  }
  return [vscode.Uri.joinPath(documentUri, '..')];
}

export function createWebviewUriResolver(webview: {
  asWebviewUri: (uri: vscode.Uri) => vscode.Uri;
}): WebviewUriResolver {
  return {
    asWebviewUri: (localUri) =>
      webview.asWebviewUri(
        localUri instanceof vscode.Uri ? localUri : vscode.Uri.parse(localUri.toString()),
      ),
  };
}

function splitPathAndSuffix(src: string): { pathPart: string; suffix: string } {
  const splitIdx = src.search(/[?#]/);
  return splitIdx < 0
    ? { pathPart: src, suffix: '' }
    : { pathPart: src.slice(0, splitIdx), suffix: src.slice(splitIdx) };
}

function resolvePathWithinRoot(
  decodedPath: string,
  rootPath: string,
  docDirPath: string,
): string | undefined {
  const resolved = decodedPath.startsWith('/')
    ? path.posix.normalize(path.posix.join(rootPath, decodedPath.slice(1)))
    : path.posix.normalize(path.posix.join(docDirPath, decodedPath));
  return isPathWithinRoot(resolved, rootPath) ? resolved : undefined;
}

function resolveDisplayImageTarget(
  src: string,
  mdUri: MdFileUri,
  rootUri?: MdFileUri,
): { targetUri: MdFileUri; suffix: string } | undefined {
  // Reject empty, any scheme (http/https/data/file/Windows drive), protocol-relative, NUL, and backslashes
  if (
    !src ||
    /^[a-z][a-z0-9+.-]*:/i.test(src) ||
    src.startsWith('//') ||
    src.includes('\0') ||
    src.includes('\\')
  ) {
    return undefined;
  }

  const { pathPart, suffix } = splitPathAndSuffix(src);
  if (!pathPart) {
    return undefined;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathPart);
  } catch {
    return undefined;
  }
  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return undefined;
  }
  if (!hasAllowedDisplayImageExtension(decodedPath)) {
    return undefined;
  }

  const baseUri = toVscodeUri(mdUri);
  if (baseUri?.scheme === 'untitled') {
    return undefined;
  }

  if (baseUri) {
    const allowedRoot = rootUri ? toVscodeUri(rootUri) : getAllowedImageRoots(baseUri)[0];
    if (!allowedRoot) {
      return undefined;
    }
    const resolvedPath = resolvePathWithinRoot(
      decodedPath,
      normalizePosixDirPath(allowedRoot.path),
      normalizePosixDirPath(vscode.Uri.joinPath(baseUri, '..').path),
    );
    return resolvedPath ? { targetUri: allowedRoot.with({ path: resolvedPath }), suffix } : undefined;
  }

  // Fallback for non-URI mock inputs with fsPath only
  const docDirFsPath = path.dirname(mdUri.fsPath).replace(/\\/g, '/');
  const rootFsPath = rootUri ? rootUri.fsPath.replace(/\\/g, '/') : docDirFsPath;
  const resolvedFsPath = resolvePathWithinRoot(decodedPath, rootFsPath, docDirFsPath);
  return resolvedFsPath ? { targetUri: vscode.Uri.file(resolvedFsPath), suffix } : undefined;
}

/** Rewrite a single image src for Webview display; Document source stays relative. */
export function rewriteImageSrcForDisplay(
  src: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  const resolved = resolveDisplayImageTarget(src, mdUri, rootUri);
  if (!resolved) {
    return src;
  }
  return `${webview.asWebviewUri(resolved.targetUri).toString()}${resolved.suffix}`;
}

interface TipTapJsonNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapJsonNode[];
}

function rewriteImagesInDocNode(
  node: TipTapJsonNode,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): void {
  if (node.type === 'image' && node.attrs && typeof node.attrs.src === 'string') {
    const original = node.attrs.src;
    const rewritten = rewriteImageSrcForDisplay(original, mdUri, webview, rootUri);
    if (rewritten !== original) {
      if (typeof node.attrs.originalSrc !== 'string' || node.attrs.originalSrc.length === 0) {
        node.attrs.originalSrc = original;
      }
      node.attrs.src = rewritten;
    }
  }
  for (const child of node.content ?? []) {
    rewriteImagesInDocNode(child, mdUri, webview, rootUri);
  }
}

/** Rewrite allowed local image paths in docJson for Webview display; Document source stays relative. */
export function rewriteImageUrisInDocJson(
  docJson: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  const doc = JSON.parse(docJson) as TipTapJsonNode;
  rewriteImagesInDocNode(doc, mdUri, webview, rootUri);
  return JSON.stringify(doc);
}

/** Rewrite `<img src>` in Marp HTML for Webview display (AD-010). */
export function rewriteImageUrisInHtml(
  html: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  return html.replace(
    /(<img\b[^>]*\ssrc=)(["'])([^"']+)\2/gi,
    (_match, prefix: string, quote: string, src: string) => {
      const rewritten = rewriteImageSrcForDisplay(src, mdUri, webview, rootUri);
      return `${prefix}${quote}${rewritten}${quote}`;
    },
  );
}
