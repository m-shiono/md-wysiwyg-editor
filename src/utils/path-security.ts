import * as fs from 'fs';
import * as path from 'path';

export type RealPathResult =
  | { ok: true; realRoot: string; realTarget: string }
  | { ok: false; reason: string };

export interface ResolveRealPathAsyncOptions {
  allowMissingLeaf?: boolean;
  cachedRealRoot?: string;
}

function normalizeForComparison(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Return true iff `a` and `b` resolve to the same path (case-insensitive on `win32`).
 */
export function isSameRealPath(a: string, b: string): boolean {
  return normalizeForComparison(a) === normalizeForComparison(b);
}

/**
 * Return true iff `realTarget` is a strict descendant of `realRoot` (root itself is rejected).
 */
export function isRealPathWithinRoot(realTarget: string, realRoot: string): boolean {
  const normRoot = normalizeForComparison(realRoot);
  const normTarget = normalizeForComparison(realTarget);
  const rel = path.relative(normRoot, normTarget);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Synchronously resolve `allowedRoot` and `targetPath` via `fs.realpathSync` and verify
 * `realTarget` is a strict descendant of `realRoot`.
 * Callers scanning multiple targets under one root should pass `cachedRealRoot` to avoid
 * repeated `realpathSync(allowedRoot)` syscalls.
 */
export function resolveRealPathWithinRoot(
  allowedRoot: string,
  targetPath: string,
  cachedRealRoot?: string,
): RealPathResult {
  try {
    const resolvedRoot = path.resolve(allowedRoot);
    const resolvedTarget = path.resolve(targetPath);
    const realRoot = cachedRealRoot ? path.resolve(cachedRealRoot) : fs.realpathSync(resolvedRoot);
    const realTarget = fs.realpathSync(resolvedTarget);
    if (!isRealPathWithinRoot(realTarget, realRoot)) {
      return { ok: false, reason: 'outside_root' };
    }
    return { ok: true, realRoot, realTarget };
  } catch {
    return { ok: false, reason: 'realpath_failed' };
  }
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Asynchronously resolve `allowedRoot` and `targetPath` via `fs.promises.realpath`.
 * When `allowMissingLeaf` is true, walks up to the nearest existing ancestor (rejecting
 * dangling symlinks) so missing subdirectories under a symlinked parent are caught
 * before `createDirectory` or `writeFile`.
 */
export async function resolveRealPathWithinRootAsync(
  allowedRoot: string,
  targetPath: string,
  options?: ResolveRealPathAsyncOptions,
): Promise<RealPathResult> {
  let realRoot: string;
  try {
    realRoot = options?.cachedRealRoot
      ? path.resolve(options.cachedRealRoot)
      : await fs.promises.realpath(path.resolve(allowedRoot));
  } catch {
    return { ok: false, reason: 'root_realpath_failed' };
  }

  const resolvedTarget = path.resolve(targetPath);
  if (!options?.allowMissingLeaf) {
    try {
      const realTarget = await fs.promises.realpath(resolvedTarget);
      if (!isRealPathWithinRoot(realTarget, realRoot)) {
        return { ok: false, reason: 'outside_root' };
      }
      return { ok: true, realRoot, realTarget };
    } catch {
      return { ok: false, reason: 'realpath_failed' };
    }
  }

  const missingSegments: string[] = [];
  let cursor = resolvedTarget;
  for (;;) {
    try {
      const realAncestor = await fs.promises.realpath(cursor);
      const ancestorMatchesRoot = isSameRealPath(realAncestor, realRoot);
      const ancestorWithinRoot = isRealPathWithinRoot(realAncestor, realRoot);
      if (missingSegments.length === 0) {
        if (!ancestorWithinRoot) {
          return { ok: false, reason: 'outside_root' };
        }
        return { ok: true, realRoot, realTarget: realAncestor };
      }
      if (!ancestorMatchesRoot && !ancestorWithinRoot) {
        return { ok: false, reason: 'outside_root' };
      }
      const realTarget = path.resolve(realAncestor, ...missingSegments.reverse());
      if (!isRealPathWithinRoot(realTarget, realRoot)) {
        return { ok: false, reason: 'outside_root' };
      }
      return { ok: true, realRoot, realTarget };
    } catch (error) {
      if (!isEnoent(error)) {
        return { ok: false, reason: 'realpath_failed' };
      }
      // Reject dangling symlinks rather than walking past them to an in-root parent.
      try {
        const stat = await fs.promises.lstat(cursor);
        if (stat.isSymbolicLink()) {
          return { ok: false, reason: 'dangling_symlink' };
        }
      } catch {
        // Truly absent path segment; continue walking up to nearest existing parent.
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return { ok: false, reason: 'no_existing_ancestor' };
      }
      missingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}
