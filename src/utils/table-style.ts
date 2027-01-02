/**
 * Styles of a displayed HTML table. The Webview CSP blocks `style` attributes, so
 * allowed declarations are applied one by one through CSSOM.
 */

/** Paint and layout inside the table only: nothing that loads or overlaps. */
const ALLOWED_PROPERTY_RE =
  /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-(?:color|style|width))?|border-(?:collapse|spacing|radius)|padding(?:-(?:top|right|bottom|left))?|margin(?:-(?:top|right|bottom|left))?|(?:min-|max-)?(?:width|height)|text-(?:align|decoration|indent|transform)|vertical-align|font(?:-(?:family|size|style|variant|weight))?|line-height|letter-spacing|word-spacing|white-space|word-break|overflow-wrap|list-style(?:-type)?|caption-side|table-layout)$/;

export interface StyleDeclaration {
  property: string;
  value: string;
  priority: '' | 'important';
}

function isAllowedDeclaration(property: string, value: string): boolean {
  if (!ALLOWED_PROPERTY_RE.test(property) || value === '') {
    return false;
  }
  // Escapes could hide a function name; these functions fetch external resources.
  if (value.includes('\\') || /(?:url|image|image-set|cross-fade|src|element)\s*\(/i.test(value)) {
    return false;
  }
  // Negative spacing would pull content over its neighbours.
  return !(
    /^(?:margin|text-indent|letter-spacing|word-spacing)/.test(property) &&
    /(?:^|[\s(])-/.test(value)
  );
}

export function parseTableStyle(cssText: string): StyleDeclaration[] {
  const result: StyleDeclaration[] = [];
  for (const declaration of cssText.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const raw = declaration.slice(colon + 1).trim();
    const important = /!\s*important\s*$/i.exec(raw);
    const value = important ? raw.slice(0, important.index).trim() : raw;
    if (isAllowedDeclaration(property, value)) {
      result.push({ property, value, priority: important ? 'important' : '' });
    }
  }
  return result;
}

/** HTML length attribute: a bare number means pixels. */
function length(value: string): string {
  return /^\d+(?:\.\d+)?$/.test(value) ? `${value}px` : value;
}

/**
 * Presentation attributes as a style, because the editor stylesheet would
 * otherwise override them. A `style` attribute on the element takes precedence.
 */
export function styleFromAttributes(
  tagName: string,
  getAttribute: (name: string) => string | null,
): string {
  const declarations: string[] = [];
  const add = (property: string, value: string | null): void => {
    if (value !== null && value !== '' && !value.includes(';')) {
      declarations.push(`${property}: ${value}`);
    }
  };
  const width = getAttribute('width');
  const height = getAttribute('height');
  const align = getAttribute('align')?.toLowerCase() ?? null;
  if (tagName !== 'img') {
    add('width', width === null ? null : length(width));
    add('height', height === null ? null : length(height));
  }
  if (tagName === 'table') {
    add('margin-left', align === 'center' || align === 'right' ? 'auto' : null);
    add('margin-right', align === 'center' ? 'auto' : null);
  } else if (tagName !== 'img') {
    add('text-align', align);
  }
  add('vertical-align', getAttribute('valign'));
  add('background-color', getAttribute('bgcolor'));
  add('color', getAttribute('color'));
  add('font-family', getAttribute('face'));
  if (getAttribute('nowrap') !== null) {
    add('white-space', 'nowrap');
  }
  return declarations.join('; ');
}
