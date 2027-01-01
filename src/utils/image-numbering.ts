const ALLOWED_IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.avif',
  '.bmp',
  '.ico',
]);

/** Check whether a decoded image path has an allowed image extension (reject dotfiles like `.png`). */
export function hasAllowedDisplayImageExtension(decodedPath: string): boolean {
  const base = decodedPath.split(/[\\/]/).pop() ?? decodedPath;
  const extMatch = /[^.]\.[a-z0-9]+$/i.exec(base);
  if (!extMatch) {
    return false;
  }
  const dotIdx = base.lastIndexOf('.');
  return dotIdx > 0 && ALLOWED_IMAGE_EXTENSIONS.has(base.slice(dotIdx).toLowerCase());
}

const IMAGE_FILENAME_PATTERN = /^image-(\d{4,})\.[a-z0-9]+$/i;

/** Compute next image sequence from existing filenames in img/ directory. */
export function getNextImageSequence(filenames: string[]): number {
  let max = 0;
  for (const name of filenames) {
    const base = name.split('/').pop() ?? name;
    const match = IMAGE_FILENAME_PATTERN.exec(base);
    if (match) {
      max = Math.max(max, parseInt(match[1], 10));
    }
  }
  return max + 1;
}

/** Format image filename with zero-padded sequence (minimum 4 digits). */
export function formatImageFilename(sequence: number, extension: string): string {
  const seq = Math.max(1, sequence);
  const ext = extension.replace(/^\./, '').toLowerCase();
  return `image-${String(seq).padStart(4, '0')}.${ext}`;
}

/** Map MIME type to file extension. */
export function mimeToExtension(mime: string): string | undefined {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/webp': 'webp',
  };
  return map[mime.toLowerCase()];
}

/** Validate image path stays within workspace img/ directory. */
export function isSafeImagePath(_mdUri: string, imageRelativePath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(imageRelativePath);
  } catch {
    return false;
  }
  if (imageRelativePath.includes('\0') || decoded.includes('\0')) {
    return false;
  }
  if (imageRelativePath.includes('..') || decoded.includes('..')) {
    return false;
  }
  if (!imageRelativePath.startsWith('img/') || !decoded.startsWith('img/')) {
    return false;
  }
  if (/[\\]/.test(imageRelativePath) || /[\\]/.test(decoded)) {
    return false;
  }
  return hasAllowedDisplayImageExtension(decoded);
}

