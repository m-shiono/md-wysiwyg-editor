import DOMPurify from 'dompurify';
import { parseTableStyle, styleFromAttributes } from '../src/utils/table-style';

const TABLE_SANITIZE_CONFIG = {
  FORBID_TAGS: ['style', 'form', 'textarea', 'button', 'select', 'option'],
  FORBID_ATTR: ['class', 'id', 'name', 'background', 'autofocus'],
};

/** Displays a table that is kept as written, with the styles the CSP allows. */
export function renderHtmlTable(target: HTMLElement, html: string): void {
  const template = document.createElement('template');
  template.innerHTML = DOMPurify.sanitize(html, TABLE_SANITIZE_CONFIG);
  template.content.querySelectorAll('input').forEach((input) => {
    if (input.getAttribute('type') === 'checkbox') {
      input.disabled = true;
    } else {
      input.remove();
    }
  });
  const pending: Array<{ element: HTMLElement; cssText: string }> = [];
  template.content.querySelectorAll<HTMLElement>('*').forEach((element) => {
    const fromAttributes = styleFromAttributes(element.tagName.toLowerCase(), (name) =>
      element.getAttribute(name),
    );
    const cssText = `${fromAttributes};${element.getAttribute('style') ?? ''}`;
    element.removeAttribute('style');
    if (cssText !== ';') {
      pending.push({ element, cssText });
    }
  });
  target.classList.add('html-table-block');
  target.textContent = '';
  target.appendChild(template.content);
  for (const { element, cssText } of pending) {
    for (const { property, value, priority } of parseTableStyle(cssText)) {
      element.style?.setProperty(property, value, priority);
    }
  }
}
