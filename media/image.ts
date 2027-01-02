import {
  applyImageSizePreset,
  isImageFileDrag,
  shouldCloseLightbox,
  shouldOpenLightbox,
  toggleImageAlign,
  type Align as ImageAlign,
} from '../src/utils/image-operations';
import { flushPendingVisualUpdate, postDocUpdate } from './visual-sync';
import { session, vscode } from './webview-context';

export function isImageLightboxOpen(): boolean {
  const lb = getImageLightbox();
  return !!lb && !lb.classList.contains('hidden');
}

// --- Image Rich Editing (Popover, Lightbox, Drag & Drop) ---

let activeImageElement: HTMLImageElement | null = null;

let imagePopoverReopenTimer: ReturnType<typeof setTimeout> | undefined;

let imageEditingHandlersAttached = false;

function getImagePopover(): HTMLElement | null {
  return document.getElementById('image-popover');
}

function getImageLightbox(): HTMLElement | null {
  return document.getElementById('image-lightbox');
}

function openLightbox(src: string, alt: string): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  const img = lightbox.querySelector('.lightbox-image') as HTMLImageElement | null;
  const caption = lightbox.querySelector('.lightbox-caption') as HTMLElement | null;
  if (img) {
    img.setAttribute('src', src);
    img.setAttribute('alt', alt || '');
  }
  if (caption) {
    caption.textContent = alt || '';
  }
  lightbox.classList.remove('hidden');
}

function closeLightbox(): void {
  const lightbox = getImageLightbox();
  if (!lightbox) {
    return;
  }
  lightbox.classList.add('hidden');
}

export function hideImagePopover(): void {
  if (imagePopoverReopenTimer !== undefined) {
    clearTimeout(imagePopoverReopenTimer);
    imagePopoverReopenTimer = undefined;
  }
  const popover = getImagePopover();
  if (popover) {
    popover.classList.add('hidden');
  }
  activeImageElement = null;
}

function positionImagePopover(img: HTMLImageElement): void {
  const popover = getImagePopover();
  if (!popover) {
    return;
  }
  const rect = img.getBoundingClientRect();
  popover.style.left = '';
  popover.style.top = '';
  popover.classList.remove('hidden');
  const popRect = popover.getBoundingClientRect();
  const margin = 8;
  let top = window.scrollY + rect.bottom + 6;
  if (popRect.height > 0 && rect.bottom + 6 + popRect.height > window.innerHeight - margin) {
    top = Math.max(window.scrollY + margin, window.scrollY + rect.top - popRect.height - 6);
  }
  const clampedLeft = Math.max(margin, rect.left);
  let left = window.scrollX + clampedLeft;
  if (popRect.width > 0 && clampedLeft + popRect.width > window.innerWidth - margin) {
    left = Math.max(
      window.scrollX + margin,
      window.scrollX + window.innerWidth - popRect.width - margin,
    );
  }
  popover.style.top = `${top}px`;
  popover.style.left = `${left}px`;
}

function showImagePopover(img: HTMLImageElement): void {
  if (session.readonly || session.editorMode !== 'markdown') {
    hideImagePopover();
    return;
  }
  activeImageElement = img;
  const popover = getImagePopover();
  if (!popover) {
    return;
  }

  const altInput = popover.querySelector('#image-alt-input') as HTMLInputElement | null;
  if (altInput) {
    altInput.value = img.getAttribute('alt') || '';
  }

  const currentWidth = img.getAttribute('width') || img.getAttribute('data-width') || '';
  for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-preset]')) {
    const preset = btn.getAttribute('data-preset');
    const isActive = preset === currentWidth || (preset === '100%' && !currentWidth);
    btn.classList.toggle('active', isActive);
  }

  const currentAlign = img.getAttribute('align') || img.getAttribute('data-align') || '';
  for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-align]')) {
    const a = btn.getAttribute('data-align');
    btn.classList.toggle('active', a === currentAlign);
  }

  positionImagePopover(img);
}

function updateActiveImageAttributes(attrs: {
  width?: string | null;
  align?: ImageAlign;
  alt?: string;
}): void {
  if (!session.editor || !activeImageElement) {
    return;
  }
  try {
    flushPendingVisualUpdate();
    const rawPos = session.editor.view.posAtDOM(activeImageElement, 0);
    if (typeof rawPos !== 'number' || rawPos < 0) {
      return;
    }
    let targetPos = rawPos;
    let node = session.editor.state.doc.nodeAt(targetPos);
    if (!node || node.type.name !== 'image') {
      const resolved = session.editor.state.doc.resolve(rawPos);
      if (resolved.nodeBefore && resolved.nodeBefore.type.name === 'image') {
        targetPos = rawPos - resolved.nodeBefore.nodeSize;
        node = resolved.nodeBefore;
      } else if (resolved.nodeAfter && resolved.nodeAfter.type.name === 'image') {
        node = resolved.nodeAfter;
      } else {
        return;
      }
    }
    const updatedAttrs: Record<string, unknown> = {
      ...node.attrs,
    };
    if (attrs.width !== undefined) {
      updatedAttrs.width = attrs.width;
    }
    if (attrs.align !== undefined) {
      updatedAttrs.align = attrs.align;
    }
    if (attrs.alt !== undefined) {
      updatedAttrs.alt = attrs.alt;
    }

    const tr = session.editor.state.tr.setNodeMarkup(targetPos, undefined, updatedAttrs);
    session.editor.view.dispatch(tr);
    postDocUpdate();

    if (imagePopoverReopenTimer !== undefined) {
      clearTimeout(imagePopoverReopenTimer);
    }
    imagePopoverReopenTimer = setTimeout(() => {
      imagePopoverReopenTimer = undefined;
      const domNode = session.editor?.view.nodeDOM(targetPos);
      const newImg =
        domNode instanceof HTMLImageElement
          ? domNode
          : domNode instanceof HTMLElement
            ? domNode.querySelector('img')
            : null;
      if (newImg) {
        showImagePopover(newImg);
      }
    }, 10);
  } catch {
    // DOM to node lookup failed
  }
}

export function attachImageEditingHandlers(): void {
  if (imageEditingHandlersAttached) {
    return;
  }
  imageEditingHandlersAttached = true;
  const popover = getImagePopover();
  if (popover) {
    for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-preset]')) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const preset = btn.getAttribute('data-preset') || '';
        const newWidth = applyImageSizePreset(preset);
        updateActiveImageAttributes({ width: newWidth });
      });
    }

    for (const btn of popover.querySelectorAll<HTMLButtonElement>('button[data-align]')) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const clicked = btn.getAttribute('data-align') as 'left' | 'center' | 'right';
        const curAlign = (activeImageElement?.getAttribute('data-align') ||
          activeImageElement?.getAttribute('align') ||
          null) as ImageAlign;
        const newAlign = toggleImageAlign(curAlign, clicked);
        updateActiveImageAttributes({ align: newAlign });
      });
    }

    const altInput = popover.querySelector('#image-alt-input') as HTMLInputElement | null;
    if (altInput) {
      let altCommittedByEnter = false;
      altInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          const currentAlt = activeImageElement?.getAttribute('alt') ?? '';
          if (altInput.value !== currentAlt) {
            altCommittedByEnter = true;
            updateActiveImageAttributes({ alt: altInput.value });
          }
          try {
            altInput.blur();
          } finally {
            altCommittedByEnter = false;
          }
        } else if (e.key === 'Escape') {
          e.preventDefault();
          hideImagePopover();
        }
      });
      altInput.addEventListener('change', () => {
        if (altCommittedByEnter) {
          altCommittedByEnter = false;
          return;
        }
        const currentAlt = activeImageElement?.getAttribute('alt') ?? '';
        if (altInput.value !== currentAlt) {
          updateActiveImageAttributes({ alt: altInput.value });
        }
      });
    }

    const zoomBtn = popover.querySelector("button[data-action='zoom']") as HTMLButtonElement | null;
    if (zoomBtn) {
      zoomBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (activeImageElement) {
          openLightbox(activeImageElement.src, activeImageElement.alt);
        }
      });
    }
  }

  const lightbox = getImageLightbox();
  if (lightbox) {
    lightbox.querySelector('.lightbox-backdrop')?.addEventListener('click', () => {
      if (shouldCloseLightbox({ target: 'backdrop' })) {
        closeLightbox();
      }
    });
    lightbox.querySelector('.lightbox-close')?.addEventListener('click', () => {
      closeLightbox();
    });
    lightbox.querySelector('.lightbox-image')?.addEventListener('click', (e) => {
      e.stopPropagation();
    });
  }

  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Escape') {
        if (isImageLightboxOpen()) {
          if (shouldCloseLightbox({ key: 'Escape', target: 'none' })) {
            e.preventDefault();
            e.stopPropagation();
            closeLightbox();
            return;
          }
        }
        hideImagePopover();
      }
    },
    true,
  );

  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === 'IMG' && !target.classList.contains('lightbox-image')) {
      const img = target as HTMLImageElement;
      const mode = session.editorMode === 'preview' ? 'preview' : 'visual';
      if (shouldOpenLightbox({ mode, readonly: session.readonly, trigger: 'click' })) {
        openLightbox(img.src, img.alt);
      } else if (!session.readonly && session.editorMode === 'markdown') {
        showImagePopover(img);
      }
      return;
    }
    if (popover && !popover.contains(target) && target !== activeImageElement) {
      hideImagePopover();
    }
  });

  document.addEventListener('dblclick', (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.tagName === 'IMG' && !target.classList.contains('lightbox-image')) {
      const img = target as HTMLImageElement;
      const mode = session.editorMode === 'preview' ? 'preview' : 'visual';
      if (shouldOpenLightbox({ mode, readonly: session.readonly, trigger: 'dblclick' })) {
        openLightbox(img.src, img.alt);
      }
    }
  });
}

function inferImageMimeFromName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

export function attachImageDragDropHandlers(): void {
  if (document.body.dataset.imageDropBound === '1') {
    return;
  }
  document.body.dataset.imageDropBound = '1';

  window.addEventListener('dragover', (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
    }
  });

  window.addEventListener('drop', (event) => {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (isImageFileDrag(types)) {
      event.preventDefault();
      if (session.readonly || session.editorMode === 'preview') {
        return;
      }
      const files = Array.from(event.dataTransfer?.files ?? []).filter(
        (file) => file.type.startsWith('image/') || /\.(png|jpe?g|gif|svg|webp)$/i.test(file.name),
      );
      if (files.length === 0) {
        return;
      }
      void (async () => {
        for (const file of files) {
          const base64 = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => {
              const result = typeof reader.result === 'string' ? reader.result : '';
              resolve(result.split(',')[1] ?? '');
            };
            reader.onerror = () => resolve('');
            reader.readAsDataURL(file);
          });
          if (base64) {
            vscode.postMessage({
              type: 'pasteImage',
              mime: file.type || inferImageMimeFromName(file.name),
              dataBase64: base64,
              fileName: file.name,
              isMultiDrop: files.length > 1,
            });
          }
        }
      })();
    }
  });
}
