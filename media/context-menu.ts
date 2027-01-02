import { session } from './webview-context';
import { copySelectionToClipboard } from './clipboard';

export function closeSelectionContextMenu(): void {
  document.getElementById('selection-context-menu')?.classList.add('hidden');
  session.pendingContextMenuPayload = null;
}

export function positionContextMenu(
  menu: HTMLElement,
  clientX: number,
  clientY: number,
  fallbackHeight: number,
): void {
  menu.classList.remove('hidden');

  const menuWidth = menu.offsetWidth || 180;
  const menuHeight = menu.offsetHeight || fallbackHeight;
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  let left = clientX;
  let top = clientY;

  if (left + menuWidth > viewportWidth) {
    left = Math.max(0, viewportWidth - menuWidth - 8);
  }
  if (top + menuHeight > viewportHeight) {
    top = Math.max(0, viewportHeight - menuHeight - 8);
  }

  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

export function updateContextMenuCopyButtons(menu: HTMLElement, hasSelection: boolean): void {
  menu.querySelectorAll<HTMLButtonElement>('[data-copy-op]').forEach((btn) => {
    btn.disabled = !hasSelection;
  });
}

export function bindCopyOpMenuItems(menuEl: HTMLElement, closeMenu: () => void): void {
  menuEl.querySelectorAll('[data-copy-op]').forEach((item) => {
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      const op = (item as HTMLElement).getAttribute('data-copy-op');
      const snapshot = session.pendingContextMenuPayload;
      closeMenu();
      if (op === 'plain') {
        void copySelectionToClipboard(true, snapshot);
      } else if (op === 'rich') {
        void copySelectionToClipboard(false, snapshot);
      }
    });
  });
}
