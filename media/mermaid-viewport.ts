export /** Viewport zoom step / bounds — separate from density fontSize (AD-005). */
const MERMAID_VIEWPORT_ZOOM_STEP = 1.25;

const MERMAID_VIEWPORT_MIN_SCALE = 0.2;

const MERMAID_VIEWPORT_MAX_SCALE = 8;

export function clampMermaidViewportScale(scale: number): number {
  return Math.min(MERMAID_VIEWPORT_MAX_SCALE, Math.max(MERMAID_VIEWPORT_MIN_SCALE, scale));
}

export function applyViewportZoom(
  canvas: HTMLElement,
  scale: number,
  panX: number = 0,
  panY: number = 0,
): void {
  if (panX !== 0 || panY !== 0) {
    canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
  } else {
    canvas.style.transform = `scale(${scale})`;
  }
}

function getDiagramNaturalDimensions(preview: HTMLElement): {
  naturalW: number;
  naturalH: number;
} {
  const svg = preview.querySelector('svg');
  if (!svg) {
    return { naturalW: 1, naturalH: 1 };
  }
  const vb = (svg as SVGSVGElement).viewBox?.baseVal;
  const naturalW =
    (vb && vb.width > 0 ? vb.width : 0) ||
    (svg as SVGSVGElement).width?.baseVal?.value ||
    svg.getBoundingClientRect().width ||
    1;
  const naturalH =
    (vb && vb.height > 0 ? vb.height : 0) ||
    (svg as SVGSVGElement).height?.baseVal?.value ||
    svg.getBoundingClientRect().height ||
    1;
  return { naturalW, naturalH };
}

export /**
 * Keep scaled diagram inside the viewport frame bounds, preventing left/top clipping on zoom.
 */
function getClampedPanOffsets(
  viewport: HTMLElement,
  preview: HTMLElement,
  scale: number,
  currentPanX: number,
  currentPanY: number,
  alignToStart: boolean = false,
): { x: number; y: number } {
  const { naturalW, naturalH } = getDiagramNaturalDimensions(preview);
  const frameW = Math.max(1, viewport.clientWidth - 24);
  const frameH = Math.max(1, viewport.clientHeight - 16);
  const scaledW = naturalW * scale;
  const scaledH = naturalH * scale;

  let x = currentPanX;
  let y = currentPanY;

  if (scaledW > frameW) {
    const overflowX = (scaledW - frameW) / 2;
    if (alignToStart) {
      x = overflowX;
    } else {
      x = Math.max(-overflowX, Math.min(overflowX, x));
    }
  } else {
    x = 0;
  }

  if (scaledH > frameH) {
    const overflowY = (scaledH - frameH) / 2;
    if (alignToStart) {
      y = overflowY;
    } else {
      y = Math.max(-overflowY, Math.min(overflowY, y));
    }
  } else {
    y = 0;
  }

  return { x, y };
}

/**
 * After natural scale 1 / Fit contain: center axes where the diagram is smaller
 * than the frame (flex CSS); when layout overflows, scroll to mid so
 * transform-origin center aligns with the viewport. Clears pan offsets.
 */
function centerOnSmallerAxes(viewport: HTMLElement): void {
  const frameW = Math.max(1, viewport.clientWidth);
  const frameH = Math.max(1, viewport.clientHeight);
  viewport.scrollLeft = Math.max(0, (viewport.scrollWidth - frameW) / 2);
  viewport.scrollTop = Math.max(0, (viewport.scrollHeight - frameH) / 2);
}

export /**
 * Fit diagram SVG into the mermaid-viewport frame (contain).
 * Scale may be greater than 1 so a diagram smaller than the frame grows to touch
 * the limiting edges. The other axis stays centered; all four edges meet only
 * when the diagram and frame share an aspect ratio.
 */
function fitToViewport(viewport: HTMLElement, canvas: HTMLElement, preview: HTMLElement): number {
  const svg = preview.querySelector('svg');
  if (!svg) {
    applyViewportZoom(canvas, 1);
    centerOnSmallerAxes(viewport);
    return 1;
  }
  if (viewport.clientWidth <= 16 || viewport.clientHeight <= 16) {
    return 1;
  }
  // Reset transform to measure natural size
  applyViewportZoom(canvas, 1);
  const frameW = Math.max(1, viewport.clientWidth - 8);
  const frameH = Math.max(1, viewport.clientHeight - 8);
  const { naturalW, naturalH } = getDiagramNaturalDimensions(preview);
  const scale = clampMermaidViewportScale(
    Math.min(frameW / Math.max(1, naturalW), frameH / Math.max(1, naturalH)),
  );
  applyViewportZoom(canvas, scale);
  centerOnSmallerAxes(viewport);
  return scale;
}

export function createMermaidViewportToolbar(): {
  toolbar: HTMLElement;
  zoomInBtn: HTMLButtonElement;
  zoomOutBtn: HTMLButtonElement;
  fitBtn: HTMLButtonElement;
} {
  const toolbar = document.createElement('div');
  toolbar.classList.add('mermaid-viewport-toolbar');
  toolbar.setAttribute('contenteditable', 'false');
  // Native <button aria-label="…"> for keyboard reachability (AD-011 / TC-007)
  toolbar.innerHTML = [
    '<button type="button" aria-label="Zoom out">−</button>',
    '<button type="button" aria-label="Zoom in">+</button>',
    '<button type="button" aria-label="Fit">Fit</button>',
  ].join('');

  const buttons = toolbar.querySelectorAll('button');
  const zoomOutBtn = buttons[0] as HTMLButtonElement;
  const zoomInBtn = buttons[1] as HTMLButtonElement;
  const fitBtn = buttons[2] as HTMLButtonElement;
  return { toolbar, zoomInBtn, zoomOutBtn, fitBtn };
}

export /**
 * Spec Gap RK-004 resolution: pan starts with primary-button drag inside
 * `.mermaid-viewport`, adjusting native scrollLeft/scrollTop or callback delta. No modifier key
 * or middle-button is required. Source text lives outside the frame so Preview
 * RO selection conflicts are avoided. Viewport ops never post Document edits.
 */
function attachMermaidViewportPan(
  viewport: HTMLElement,
  onPan: (dx: number, dy: number) => void,
): () => void {
  let isPanning = false;
  let lastX = 0;
  let lastY = 0;
  let activePointerId: number | null = null;

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest('button')) {
      return;
    }
    isPanning = true;
    activePointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    viewport.classList.add('is-panning');
    try {
      viewport.setPointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture is unavailable (e.g. synthetic events)
    }
    event.preventDefault();
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!isPanning || activePointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    onPan(dx, dy);
  };

  const endPan = (event: PointerEvent): void => {
    if (!isPanning || activePointerId !== event.pointerId) {
      return;
    }
    isPanning = false;
    activePointerId = null;
    viewport.classList.remove('is-panning');
    try {
      viewport.releasePointerCapture(event.pointerId);
    } catch {
      // already released
    }
  };

  viewport.addEventListener('pointerdown', onPointerDown);
  viewport.addEventListener('pointermove', onPointerMove);
  viewport.addEventListener('pointerup', endPan);
  viewport.addEventListener('pointercancel', endPan);

  return () => {
    viewport.removeEventListener('pointerdown', onPointerDown);
    viewport.removeEventListener('pointermove', onPointerMove);
    viewport.removeEventListener('pointerup', endPan);
    viewport.removeEventListener('pointercancel', endPan);
  };
}
