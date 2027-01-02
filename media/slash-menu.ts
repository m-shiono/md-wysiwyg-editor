import {
  detectSlashTrigger,
  filterSlashCommands,
  type SlashCommandItem,
} from '../src/utils/slash-commands';
import {
  flushPendingVisualUpdate,
  getCurrentVisualSelectionSnapshot,
  visualUndoTracker,
} from './visual-sync';
import { session, vscode } from './webview-context';

let slashMenuOpen = false;

let slashMenuItems: SlashCommandItem[] = [];

let slashMenuSelectedIndex = 0;

let slashTriggerRange: { from: number; to: number } | null = null;

function getSlashMenuEl(): HTMLElement | null {
  return document.getElementById('slash-menu');
}

export function hideSlashMenu(): void {
  slashMenuOpen = false;
  slashMenuItems = [];
  slashMenuSelectedIndex = 0;
  slashTriggerRange = null;
  getSlashMenuEl()?.classList.add('hidden');
}

function renderSlashMenuItems(): void {
  const menu = getSlashMenuEl();
  if (!menu) {
    return;
  }
  menu.textContent = '';
  const frag = document.createDocumentFragment();
  slashMenuItems.forEach((item, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = idx === slashMenuSelectedIndex ? 'slash-menu-item active' : 'slash-menu-item';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === slashMenuSelectedIndex));
    btn.setAttribute('data-slash-index', String(idx));
    btn.setAttribute('data-slash-id', item.id);

    const label = document.createElement('span');
    label.className = 'slash-menu-label';
    label.textContent = item.label;

    const desc = document.createElement('span');
    desc.className = 'slash-menu-desc';
    desc.textContent = item.description;

    btn.appendChild(label);
    btn.appendChild(desc);
    frag.appendChild(btn);
  });
  menu.appendChild(frag);
  const activeEl = menu.querySelector('.slash-menu-item.active') as HTMLElement | null;
  if (activeEl && typeof activeEl.scrollIntoView === 'function') {
    activeEl.scrollIntoView({ block: 'nearest' });
  }
}

function positionSlashMenu(pos: number): void {
  const menu = getSlashMenuEl();
  if (!menu || !session.editor) {
    return;
  }
  let left = 24;
  let top = 120;
  try {
    const coords = session.editor.view.coordsAtPos(pos);
    left = Math.max(8, Math.min((window.innerWidth || 800) - 290, coords.left));
    top = Math.max(8, Math.min((window.innerHeight || 600) - 270, coords.bottom + 6));
  } catch {
    const editorEl = document.getElementById('editor');
    if (editorEl) {
      const rect = editorEl.getBoundingClientRect();
      left = rect.left + 24;
      top = rect.top + 32;
    }
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.classList.remove('hidden');
}

export function updateSlashMenuFromSelection(): void {
  if (
    !session.editor ||
    session.suppressUpdate ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    session.isVisualComposing
  ) {
    hideSlashMenu();
    return;
  }
  const { from, to, $from } = session.editor.state.selection;
  if (from !== to) {
    hideSlashMenu();
    return;
  }
  if ($from.parent.type.name === 'codeBlock' || session.editor.isActive('code')) {
    hideSlashMenu();
    return;
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc');
  const match = detectSlashTrigger(textBefore);
  if (!match) {
    hideSlashMenu();
    return;
  }
  const filtered = filterSlashCommands(match.query);
  if (filtered.length === 0) {
    hideSlashMenu();
    return;
  }
  slashMenuItems = filtered;
  slashMenuSelectedIndex = 0;
  slashTriggerRange = { from: from - match.matchLength, to: from };
  slashMenuOpen = true;
  renderSlashMenuItems();
  positionSlashMenu(from);
}

function executeSlashCommand(item: SlashCommandItem): void {
  if (
    !session.editor ||
    session.readonly ||
    session.editorMode !== 'markdown' ||
    !slashTriggerRange
  ) {
    hideSlashMenu();
    return;
  }
  const range = slashTriggerRange;
  hideSlashMenu();
  flushPendingVisualUpdate();
  session.nextVisualInputMeta = { kind: 'command', timestamp: Date.now() };

  switch (item.id) {
    case 'h1':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 1 }).run();
      break;
    case 'h2':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 2 }).run();
      break;
    case 'h3':
      session.editor.chain().focus().deleteRange(range).setHeading({ level: 3 }).run();
      break;
    case 'bulletList':
      session.editor.chain().focus().deleteRange(range).toggleBulletList().run();
      break;
    case 'orderedList':
      session.editor.chain().focus().deleteRange(range).toggleOrderedList().run();
      break;
    case 'taskList':
      session.editor.chain().focus().deleteRange(range).toggleTaskList().run();
      break;
    case 'table':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .updateAttributes('table', { tableFormat: session.insertTableFormat })
        .run();
      break;
    case 'codeBlock':
      session.editor.chain().focus().deleteRange(range).setCodeBlock().run();
      break;
    case 'mermaid':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'mermaid' })
        .insertContent('flowchart TD\n  A[Start] --> B[End]')
        .run();
      break;
    case 'plantuml':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'plantuml' })
        .insertContent('@startuml\nAlice -> Bob: Hello\n@enduml')
        .run();
      break;
    case 'math':
      session.editor
        .chain()
        .focus()
        .deleteRange(range)
        .setCodeBlock({ language: 'math' })
        .insertContent('E = mc^2')
        .run();
      break;
    case 'blockquote':
      session.editor.chain().focus().deleteRange(range).toggleBlockquote().run();
      break;
    case 'horizontalRule':
      session.editor.chain().focus().deleteRange(range).setHorizontalRule().run();
      break;
    case 'toc': {
      const beforeSel = getCurrentVisualSelectionSnapshot();
      const groupId = visualUndoTracker.nextGroupId({
        kind: 'command',
        timestamp: Date.now(),
      });
      session.pendingVisualGroupId = groupId;
      session.pendingVisualSelectionBefore = beforeSel;
      session.editor.chain().focus().deleteRange(range).run();
      flushPendingVisualUpdate(true);
      vscode.postMessage({
        type: 'insertToc',
        undoGroupId: groupId,
        selectionBefore: beforeSel,
      });
      return;
    }
  }
  flushPendingVisualUpdate();
}

export function attachSlashMenuHandlers(): void {
  const menu = getSlashMenuEl();
  if (menu && menu.dataset.bound !== '1') {
    menu.dataset.bound = '1';
    menu.addEventListener('mousedown', (event) => {
      event.preventDefault();
    });
    menu.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest(
        '.slash-menu-item',
      ) as HTMLElement | null;
      if (!btn) {
        return;
      }
      const idx = Number(btn.getAttribute('data-slash-index'));
      const item = slashMenuItems[idx];
      if (item) {
        executeSlashCommand(item);
      }
    });
  }

  const editorEl = document.getElementById('editor');
  if (editorEl && editorEl.dataset.slashKeyBound !== '1') {
    editorEl.dataset.slashKeyBound = '1';
    editorEl.addEventListener(
      'keydown',
      (event: KeyboardEvent) => {
        if (!slashMenuOpen || session.isVisualComposing || event.isComposing) {
          return;
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex = (slashMenuSelectedIndex + 1) % slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          event.stopPropagation();
          slashMenuSelectedIndex =
            (slashMenuSelectedIndex - 1 + slashMenuItems.length) % slashMenuItems.length;
          renderSlashMenuItems();
        } else if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          event.stopPropagation();
          const item = slashMenuItems[slashMenuSelectedIndex];
          if (item) {
            executeSlashCommand(item);
          }
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          hideSlashMenu();
        }
      },
      true,
    );
  }

  if (document.body.dataset.slashDismissBound !== '1') {
    document.body.dataset.slashDismissBound = '1';
    document.addEventListener('mousedown', (event) => {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('#slash-menu')) {
        hideSlashMenu();
      }
    });
  }
}
