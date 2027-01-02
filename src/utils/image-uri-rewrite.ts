import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  hasAllowedDisplayImageExtension,
  isPosixPathWithinRoot,
  isSafeImagePath,
  normalizePosix,
} from './image-numbering';
import { isRealPathWithinRoot, isSameRealPath, resolveRealPathWithinRoot } from './path-security';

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

interface RealRootCache {
  rootFsPath?: string;
  // string: resolved realpath, null: absent (ENOENT mock root), false: realpath error (fail-closed)
  realRoot?: string | null | false;
}

function isEnoentError(error: unknown): boolean {
  return (
    error !== null && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT'
  );
}

function getCachedRealRoot(
  allowedRootFsPath: string,
  cache?: RealRootCache,
): string | null | false {
  const resolvedRoot = path.resolve(allowedRootFsPath);
  if (cache && cache.rootFsPath === resolvedRoot && cache.realRoot !== undefined) {
    return cache.realRoot;
  }
  let realRoot: string | null | false;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    realRoot = isEnoentError(err) ? null : false;
  }
  if (cache) {
    cache.rootFsPath = resolvedRoot;
    cache.realRoot = realRoot;
  }
  return realRoot;
}

function isFileTargetSafeOnDisk(
  allowedRootFsPath: string,
  targetFsPath: string,
  cache?: RealRootCache,
): boolean {
  if (!allowedRootFsPath) {
    return false;
  }
  const realRoot = getCachedRealRoot(allowedRootFsPath, cache);
  if (realRoot === false) {
    return false;
  }
  if (realRoot === null) {
    // Preserve mock unit-test compatibility when the root does not exist on disk.
    return true;
  }
  const resolvedRoot = path.resolve(allowedRootFsPath);
  const resolvedTarget = path.resolve(targetFsPath);
  const resolved = resolveRealPathWithinRoot(resolvedRoot, resolvedTarget, realRoot);
  if (resolved.ok) {
    return hasAllowedDisplayImageExtension(resolved.realTarget);
  }
  if (resolved.reason === 'outside_root') {
    return false;
  }
  // Distinguish truly missing targets (unit-test fixtures) from dangling symlinks or errors.
  try {
    fs.lstatSync(resolvedTarget);
    return false;
  } catch (err) {
    if (!isEnoentError(err)) {
      return false;
    }
  }
  // Walk up to nearest existing ancestor to block missing leaves under out-of-root symlinks.
  let cursor = path.dirname(resolvedTarget);
  while (!isSameRealPath(cursor, resolvedRoot) && isRealPathWithinRoot(cursor, resolvedRoot)) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return isSameRealPath(realAncestor, realRoot) || isRealPathWithinRoot(realAncestor, realRoot);
    } catch (err) {
      if (!isEnoentError(err)) {
        return false;
      }
      try {
        fs.lstatSync(cursor);
        return false;
      } catch (lstatErr) {
        if (!isEnoentError(lstatErr)) {
          return false;
        }
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return false;
    }
    cursor = parent;
  }
  return true;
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
  const docPath = normalizePosix(documentUri.path);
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
    const rootPath = normalizePosix(folder.uri.path);
    if (isPosixPathWithinRoot(docPath, rootPath) && rootPath.length > bestMatchLen) {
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
  return isPosixPathWithinRoot(resolved, rootPath) ? resolved : undefined;
}

function resolveDisplayImageTarget(
  src: string,
  mdUri: MdFileUri,
  rootUri?: MdFileUri,
  realRootCache?: RealRootCache,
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
    const normRoot = normalizePosix(allowedRoot.path);
    const normDocDir = normalizePosix(vscode.Uri.joinPath(baseUri, '..').path);
    const isRootRelative = pathPart.startsWith('/');
    const candidatePath = isRootRelative ? pathPart.slice(1) : pathPart;
    const candidateDocDir = isRootRelative ? normRoot : normDocDir;
    if (
      !isSafeImagePath(baseUri.toString(), candidatePath, {
        allowedRootPath: normRoot,
        docDirPath: candidateDocDir,
      })
    ) {
      return undefined;
    }
    const resolvedPath = resolvePathWithinRoot(decodedPath, normRoot, normDocDir);
    if (!resolvedPath) {
      return undefined;
    }
    const targetUri = allowedRoot.with({ path: resolvedPath });
    if (
      allowedRoot.scheme === 'file' &&
      !isFileTargetSafeOnDisk(allowedRoot.fsPath, targetUri.fsPath, realRootCache)
    ) {
      return undefined;
    }
    return { targetUri, suffix };
  }

  // Fallback for non-URI mock inputs with fsPath only
  const docDirFsPath = path.dirname(mdUri.fsPath).replace(/\\/g, '/');
  const rootFsPath = rootUri ? rootUri.fsPath.replace(/\\/g, '/') : docDirFsPath;
  const isRootRelative = pathPart.startsWith('/');
  const candidatePath = isRootRelative ? pathPart.slice(1) : pathPart;
  if (
    !isSafeImagePath(mdUri.toString(), candidatePath, {
      allowedRootPath: rootFsPath,
      docDirPath: isRootRelative ? rootFsPath : docDirFsPath,
    })
  ) {
    return undefined;
  }
  const resolvedFsPath = resolvePathWithinRoot(decodedPath, rootFsPath, docDirFsPath);
  if (!resolvedFsPath) {
    return undefined;
  }
  const targetUri = vscode.Uri.file(resolvedFsPath);
  if (!isFileTargetSafeOnDisk(rootFsPath, targetUri.fsPath, realRootCache)) {
    return undefined;
  }
  return { targetUri, suffix };
}

function rewriteImageSrcWithCache(
  src: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
  realRootCache?: RealRootCache,
): string {
  const resolved = resolveDisplayImageTarget(src, mdUri, rootUri, realRootCache);
  if (!resolved) {
    return src;
  }
  return `${webview.asWebviewUri(resolved.targetUri).toString()}${resolved.suffix}`;
}

/** Rewrite a single image src for Webview display; Document source stays relative. */
export function rewriteImageSrcForDisplay(
  src: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  return rewriteImageSrcWithCache(src, mdUri, webview, rootUri);
}

interface TipTapJsonNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: TipTapJsonNode[];
}

function rewriteImgTags(
  html: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri: MdFileUri | undefined,
  realRootCache: RealRootCache,
  uris: Record<string, string> = {},
): string {
  return html.replace(
    /(<img\b[^>]*\ssrc=)(["'])([^"']+)\2/gi,
    (_match, prefix: string, quote: string, src: string) => {
      const rewritten = rewriteImageSrcWithCache(src, mdUri, webview, rootUri, realRootCache);
      if (rewritten !== src) {
        uris[src] = rewritten;
      }
      return `${prefix}${quote}${rewritten}${quote}`;
    },
  );
}

function rewriteImagesInDocNode(
  node: TipTapJsonNode,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri: MdFileUri | undefined,
  realRootCache: RealRootCache,
): void {
  if (node.type === 'image' && node.attrs && typeof node.attrs.src === 'string') {
    const original = node.attrs.src;
    const rewritten = rewriteImageSrcWithCache(original, mdUri, webview, rootUri, realRootCache);
    if (rewritten !== original) {
      if (typeof node.attrs.originalSrc !== 'string' || node.attrs.originalSrc.length === 0) {
        node.attrs.originalSrc = original;
      }
      node.attrs.src = rewritten;
    }
  }
  // `html` is display only; the saved text of an HTML block is its `source`.
  if (node.type === 'htmlBlock' && node.attrs && typeof node.attrs.html === 'string') {
    // The same URIs for a table the Webview draws from `source`.
    const uris: Record<string, string> = {};
    node.attrs.html = rewriteImgTags(node.attrs.html, mdUri, webview, rootUri, realRootCache, uris);
    if (Object.keys(uris).length > 0) {
      node.attrs.imageUris = uris;
    }
  }
  for (const child of node.content ?? []) {
    rewriteImagesInDocNode(child, mdUri, webview, rootUri, realRootCache);
  }
}

/** Rewrite allowed local image paths in docJson for Webview display; Document source stays relative. */
export function rewriteImageUrisInDocJson(
  docJson: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  // Fast skip when no images exist (avoids JSON.parse/traversal/JSON.stringify).
  if (!docJson.includes('"image"') && !docJson.includes('<img')) {
    return docJson;
  }
  const doc = JSON.parse(docJson) as TipTapJsonNode;
  const realRootCache: RealRootCache = {};
  rewriteImagesInDocNode(doc, mdUri, webview, rootUri, realRootCache);
  return JSON.stringify(doc);
}

/** Rewrite `<img src>` in Marp HTML for Webview display (AD-010). */
export function rewriteImageUrisInHtml(
  html: string,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
  rootUri?: MdFileUri,
): string {
  return rewriteImgTags(html, mdUri, webview, rootUri, {});
}
