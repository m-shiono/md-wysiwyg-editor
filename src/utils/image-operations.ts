export type Align = 'left' | 'center' | 'right' | null;
type Mode = 'visual' | 'source' | 'preview';

/**
 * Apply size preset:
 * 25% -> '25%'
 * 50% -> '50%'
 * 75% -> '75%'
 * 100% -> null (Reset)
 */
export function applyImageSizePreset(preset: string): string | null {
  if (preset === '100%' || preset === '100% (Reset)') {
    return null;
  }
  return preset;
}

/**
 * Toggle image alignment:
 * null -> clicked
 * clicked === cur -> null
 * different -> clicked
 */
export function toggleImageAlign(cur: Align, clicked: Exclude<Align, null>): Align {
  if (cur === clicked) {
    return null;
  }
  return clicked;
}

/**
 * Check if drag event contains files (rather than internal text drag).
 */
export function isImageFileDrag(types: string[]): boolean {
  return types.some((t) => t.toLowerCase() === 'files');
}

/**
 * Lightbox open conditions by mode and trigger.
 * Preview: click -> open
 * Visual: click -> select (do not open), dblclick / zoom -> open
 * Readonly: click / dblclick / zoom -> open
 */
export function shouldOpenLightbox(ctx: {
  mode: Mode;
  readonly: boolean;
  trigger: 'click' | 'dblclick' | 'zoom';
}): boolean {
  if (ctx.trigger === 'zoom' || ctx.trigger === 'dblclick') {
    return true;
  }
  if (ctx.trigger === 'click') {
    return ctx.mode === 'preview' || ctx.readonly;
  }
  return false;
}

/**
 * Lightbox close conditions:
 * Escape key or backdrop click -> close
 * Image click -> do not close
 */
export function shouldCloseLightbox(ev: {
  key?: string;
  target: 'backdrop' | 'image' | 'none';
}): boolean {
  if (ev.key === 'Escape') {
    return true;
  }
  if (ev.target === 'backdrop') {
    return true;
  }
  return false;
}
