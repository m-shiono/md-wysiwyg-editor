import DOMPurify from 'dompurify';

/** Extra viewBox padding so Mermaid titleText is not clipped (AD-003). */
const MERMAID_TITLE_VIEWBOX_PAD = 24;

/** Extra horizontal pad — long centered titles need more than vertical (leading glyph clip). */
const MERMAID_TITLE_VIEWBOX_PAD_X = 48;

export function sanitizePlantUmlSvg(svg: string): string {
  return DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    ADD_TAGS: ['foreignObject'],
    ADD_ATTR: ['xmlns'],
    FORBID_TAGS: ['form', 'input', 'textarea', 'button', 'select', 'option'],
    HTML_INTEGRATION_POINTS: { foreignobject: true },
  });
}

type SvgBounds = { minX: number; minY: number; maxX: number; maxY: number };

/**
 * Text horizontal/vertical extent — getBBox plus getComputedTextLength.
 * text-anchor middle/end can under-report left extent via getBBox alone (AD-003).
 */
function getSvgTextExtent(
  el: SVGGraphicsElement,
): { left: number; right: number; top: number; bottom: number } | null {
  if (typeof el.getBBox !== 'function') {
    return null;
  }
  try {
    const tb = el.getBBox();
    let left = tb.x;
    let right = tb.x + tb.width;
    const top = tb.y;
    const bottom = tb.y + tb.height;

    const textEl = el as SVGTextContentElement;
    if (typeof textEl.getComputedTextLength === 'function') {
      const textLen = textEl.getComputedTextLength();
      if (Number.isFinite(textLen) && textLen > 0) {
        let anchor =
          el.getAttribute('text-anchor') ||
          (typeof getComputedStyle === 'function'
            ? getComputedStyle(el).getPropertyValue('text-anchor')
            : '') ||
          'start';
        anchor = anchor.trim() || 'start';

        let anchorX: number;
        const xAttr = el.getAttribute('x');
        const xNum = xAttr !== null && xAttr !== '' ? Number(xAttr) : NaN;
        if (Number.isFinite(xNum)) {
          anchorX = xNum;
        } else if (anchor === 'middle') {
          anchorX = tb.x + tb.width / 2;
        } else if (anchor === 'end') {
          anchorX = tb.x + tb.width;
        } else {
          anchorX = tb.x;
        }

        if (anchor === 'middle') {
          left = Math.min(left, anchorX - textLen / 2);
          right = Math.max(right, anchorX + textLen / 2);
        } else if (anchor === 'end') {
          left = Math.min(left, anchorX - textLen);
          right = Math.max(right, anchorX);
        } else {
          left = Math.min(left, anchorX);
          right = Math.max(right, anchorX + textLen);
        }
      }
    }

    return { left, right, top, bottom };
  } catch {
    // getBBox / getComputedTextLength can throw for detached / display:none nodes
    return null;
  }
}

function expandBoundsForSvgText(el: SVGGraphicsElement, bounds: SvgBounds): void {
  const extent = getSvgTextExtent(el);
  if (extent) {
    bounds.minX = Math.min(bounds.minX, extent.left);
    bounds.minY = Math.min(bounds.minY, extent.top);
    bounds.maxX = Math.max(bounds.maxX, extent.right);
    bounds.maxY = Math.max(bounds.maxY, extent.bottom);
  }
  el.querySelectorAll('tspan').forEach((tspan) => {
    const tExtent = getSvgTextExtent(tspan as SVGGraphicsElement);
    if (tExtent) {
      bounds.minX = Math.min(bounds.minX, tExtent.left);
      bounds.minY = Math.min(bounds.minY, tExtent.top);
      bounds.maxX = Math.max(bounds.maxX, tExtent.right);
      bounds.maxY = Math.max(bounds.maxY, tExtent.bottom);
    }
  });
}

function expandBoundsFromBBox(el: SVGGraphicsElement, bounds: SvgBounds): boolean {
  if (typeof el.getBBox !== 'function') {
    return false;
  }
  try {
    const b = el.getBBox();
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y)) {
      return false;
    }
    if (!(b.width > 0 || b.height > 0)) {
      return false;
    }
    bounds.minX = Math.min(bounds.minX, b.x);
    bounds.minY = Math.min(bounds.minY, b.y);
    bounds.maxX = Math.max(bounds.maxX, b.x + b.width);
    bounds.maxY = Math.max(bounds.maxY, b.y + b.height);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prefer Mermaid `.titleText`; else title-like text above diagram content (not node labels).
 */
function findMermaidTitleElements(svgRoot: SVGSVGElement): SVGGraphicsElement[] {
  const byClass = Array.from(
    svgRoot.querySelectorAll(
      '.titleText, g.title > text, text.title, .diagramTitle, g.diagramTitle > text, text.diagramTitle',
    ),
  ) as SVGGraphicsElement[];
  if (byClass.length > 0) {
    return byClass;
  }

  const shapeBounds: SvgBounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  let hasShapes = false;
  svgRoot
    .querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, foreignObject')
    .forEach((node) => {
      if (expandBoundsFromBBox(node as SVGGraphicsElement, shapeBounds)) {
        hasShapes = true;
      }
    });
  if (!hasShapes) {
    return [];
  }

  const above: { el: SVGGraphicsElement; top: number }[] = [];
  svgRoot.querySelectorAll('text').forEach((node) => {
    const el = node as SVGGraphicsElement;
    const extent = getSvgTextExtent(el);
    if (!extent) {
      return;
    }
    // Title sits above diagram content; node labels overlap the shape band
    if (extent.bottom <= shapeBounds.minY + 2) {
      above.push({ el, top: extent.top });
    }
  });
  if (above.length === 0) {
    return [];
  }
  above.sort((a, b) => a.top - b.top);
  const topY = above[0].top;
  // Only the topmost band (diagram title), not every label above a subgraph
  return above.filter((item) => item.top <= topY + 4).map((item) => item.el);
}

function computeDiagramContentBounds(
  svgRoot: SVGSVGElement,
  titleEls: SVGGraphicsElement[],
): SvgBounds | null {
  const titleSet = new Set<Element>(titleEls);
  const bounds: SvgBounds = {
    minX: Infinity,
    minY: Infinity,
    maxX: -Infinity,
    maxY: -Infinity,
  };
  let found = false;

  const isUnderTitle = (node: Element): boolean => {
    for (const title of titleEls) {
      if (title === node || title.contains(node)) {
        return true;
      }
    }
    return false;
  };

  svgRoot
    .querySelectorAll(
      'path, rect, circle, ellipse, polygon, polyline, line, foreignObject, text, .label, .node',
    )
    .forEach((node) => {
      if (titleSet.has(node) || isUnderTitle(node)) {
        return;
      }
      const el = node as SVGGraphicsElement;
      if (el.tagName.toLowerCase() === 'text') {
        const extent = getSvgTextExtent(el);
        if (!extent) {
          return;
        }
        bounds.minX = Math.min(bounds.minX, extent.left);
        bounds.minY = Math.min(bounds.minY, extent.top);
        bounds.maxX = Math.max(bounds.maxX, extent.right);
        bounds.maxY = Math.max(bounds.maxY, extent.bottom);
        found = true;
        return;
      }
      if (expandBoundsFromBBox(el, bounds)) {
        found = true;
      }
    });

  return found ? bounds : null;
}

/** Shift title right via x (respects text-anchor) or transform translate. */
function shiftSvgTextByX(el: SVGGraphicsElement, deltaX: number): void {
  if (!(deltaX > 0) || !Number.isFinite(deltaX)) {
    return;
  }
  if (el.getAttribute('data-title-aligned') === 'true') {
    return;
  }
  el.setAttribute('data-title-aligned', 'true');

  const xAttr = el.getAttribute('x');
  const xNum = xAttr !== null && xAttr !== '' ? Number(xAttr) : NaN;
  if (Number.isFinite(xNum)) {
    el.setAttribute('x', String(xNum + deltaX));
  } else {
    const existing = el.getAttribute('transform')?.trim() ?? '';
    el.setAttribute(
      'transform',
      existing ? `translate(${deltaX},0) ${existing}` : `translate(${deltaX},0)`,
    );
  }

  el.querySelectorAll('tspan').forEach((tspan) => {
    const tx = tspan.getAttribute('x');
    if (tx === null || tx === '') {
      return;
    }
    const n = Number(tx);
    if (Number.isFinite(n)) {
      tspan.setAttribute('x', String(n + deltaX));
    }
  });
}

/**
 * If title hangs left of diagram content, shift it right so title left >= diagram left.
 * Prefer position shift over only growing left viewBox pad (zoom clip of leading glyphs).
 */
function alignMermaidTitleToDiagram(svgRoot: SVGSVGElement): SVGGraphicsElement[] {
  const titles = findMermaidTitleElements(svgRoot);
  if (titles.length === 0) {
    return titles;
  }
  const content = computeDiagramContentBounds(svgRoot, titles);
  if (!content || !Number.isFinite(content.minX)) {
    return titles;
  }

  for (const title of titles) {
    const extent = getSvgTextExtent(title);
    if (!extent) {
      continue;
    }
    const deltaX = content.minX - extent.left;
    if (deltaX > 0.5) {
      shiftSvgTextByX(title, deltaX);
    }
  }
  return titles;
}

export /**
 * Expand SVG viewBox / overflow so Mermaid title text is fully visible (AD-003).
 * Aligns title so it does not hang left of diagram content, then pads viewBox.
 * Display-layer only — does not touch Document / serialize.
 */
function ensureTitleVisible(svgRoot: SVGSVGElement): void {
  if (svgRoot.getAttribute('data-viewbox-adjusted') === 'true') {
    return;
  }
  try {
    svgRoot.style.overflow = 'visible';
    const titles = alignMermaidTitleToDiagram(svgRoot);

    const bbox = svgRoot.getBBox();
    if (!Number.isFinite(bbox.width) || !Number.isFinite(bbox.height) || bbox.width <= 0) {
      return;
    }
    const bounds: SvgBounds = {
      minX: bbox.x,
      minY: bbox.y,
      maxX: bbox.x + bbox.width,
      maxY: bbox.y + bbox.height,
    };
    // Include title / titleText nodes that may sit above the diagram bbox
    if (titles.length > 0) {
      titles.forEach((node) => expandBoundsForSvgText(node, bounds));
    } else {
      svgRoot.querySelectorAll('text, .titleText').forEach((node) => {
        expandBoundsForSvgText(node as SVGGraphicsElement, bounds);
      });
    }
    // Also union transformed <g>, <foreignObject>, and shape elements into svgRoot coordinates
    // so Mermaid diagrams with translated/scaled labels or edges are never clipped.
    const rootCtm = typeof svgRoot.getScreenCTM === 'function' ? svgRoot.getScreenCTM() : null;
    if (rootCtm) {
      try {
        const invRootCtm = rootCtm.inverse();
        svgRoot
          .querySelectorAll('g, foreignObject, path, rect, circle, ellipse, polygon')
          .forEach((node) => {
            const el = node as SVGGraphicsElement;
            if (typeof el.getBBox !== 'function' || typeof el.getScreenCTM !== 'function') {
              return;
            }
            const elCtm = el.getScreenCTM();
            if (!elCtm) {
              return;
            }
            const b = el.getBBox();
            if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.width > 0 || b.height > 0)) {
              return;
            }
            const m = invRootCtm.multiply(elCtm);
            const corners = [
              [b.x, b.y],
              [b.x + b.width, b.y],
              [b.x, b.y + b.height],
              [b.x + b.width, b.y + b.height],
            ];
            for (const [cx, cy] of corners) {
              const rx = m.a * cx + m.c * cy + m.e;
              const ry = m.b * cx + m.d * cy + m.f;
              if (Number.isFinite(rx) && Number.isFinite(ry)) {
                bounds.minX = Math.min(bounds.minX, rx);
                bounds.minY = Math.min(bounds.minY, ry);
                bounds.maxX = Math.max(bounds.maxX, rx);
                bounds.maxY = Math.max(bounds.maxY, ry);
              }
            }
          });
      } catch {
        // Ignore if matrix is non-invertible (e.g. hidden element)
      }
    }
    const padY = MERMAID_TITLE_VIEWBOX_PAD;
    const padX = MERMAID_TITLE_VIEWBOX_PAD_X;
    const vbX = bounds.minX - padX;
    const vbY = bounds.minY - padY;
    const vbW = Math.max(1, bounds.maxX - bounds.minX + padX * 2);
    const vbH = Math.max(1, bounds.maxY - bounds.minY + padY * 2);
    svgRoot.setAttribute('viewBox', `${vbX} ${vbY} ${vbW} ${vbH}`);
    svgRoot.setAttribute('data-viewbox-adjusted', 'true');
    // Keep width/height consistent with padded viewBox so fit math stays correct
    if (!svgRoot.getAttribute('width') || svgRoot.getAttribute('width') === '100%') {
      svgRoot.setAttribute('width', String(vbW));
    }
    if (!svgRoot.getAttribute('height') || svgRoot.getAttribute('height') === '100%') {
      svgRoot.setAttribute('height', String(vbH));
    }
  } catch {
    // SVG not in DOM yet or getBBox unavailable — overflow:visible CSS still helps
    svgRoot.style.overflow = 'visible';
  }
}
