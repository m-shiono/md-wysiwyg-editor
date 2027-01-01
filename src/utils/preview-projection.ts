import {
  rewriteImageSrcForDisplay,
  rewriteImageUrisInDocJson,
  rewriteImageUrisInHtml,
  type MdFileUri,
  type WebviewUriResolver,
} from './image-uri-rewrite';
import { renderMarpPreviewFragment, type MarpRenderOptions } from './marp-render';
import { isMarpDocument } from './is-marp-document';
import type { EditorMode } from './editor-mode';
import type { WebviewOutboundMessage } from '../webviews/messages';

type PreviewSurface = 'tiptap' | 'marp';

/** Apply display-only image URI rewrite to outbound Host → Webview messages. */
export function applyDisplayUriRewrite(
  message: WebviewOutboundMessage,
  mdUri: MdFileUri,
  webview: WebviewUriResolver,
): WebviewOutboundMessage {
  switch (message.type) {
    case 'init':
      return {
        ...message,
        docJson: rewriteImageUrisInDocJson(message.docJson, mdUri, webview),
      };
    case 'docUpdated':
      if (typeof message.docJson === 'string') {
        return {
          ...message,
          docJson: rewriteImageUrisInDocJson(message.docJson, mdUri, webview),
        };
      }
      return message;
    case 'previewMarpHtml':
      return {
        ...message,
        html: rewriteImageUrisInHtml(message.html, mdUri, webview),
      };
    case 'imageInserted':
      return {
        ...message,
        displaySrc: rewriteImageSrcForDisplay(message.relativePath, mdUri, webview),
      };
    default:
      return message;
  }
}

export function resolvePreviewSurface(editorMode: string, markdownText: string): PreviewSurface {
  if (editorMode === 'preview' && isMarpDocument(markdownText)) {
    return 'marp';
  }
  return 'tiptap';
}

/** Build Host → Webview projection messages for Preview mode refresh. */
export function buildPreviewProjectionMessages(
  editorMode: string,
  docJson: string,
  markdownText: string,
  marpOptions?: MarpRenderOptions,
): WebviewOutboundMessage[] {
  if (editorMode !== 'preview') {
    return [];
  }
  if (resolvePreviewSurface(editorMode, markdownText) === 'marp') {
    const html =
      renderMarpPreviewFragment(markdownText, { ...marpOptions, skipDetection: true }) ?? '';
    return [{ type: 'previewMarpHtml', html }];
  }
  return [{ type: 'docUpdated', docJson, markdownText }];
}

/** Preview / Markdown receive TipTap docJson from Document on mode switch. */
export function shouldProjectDocJsonOnModeSwitch(mode: EditorMode): boolean {
  return mode === 'preview' || mode === 'markdown';
}

/**
 * Outbound messages after a mode switch (display only — no disk I/O).
 * Re-projects Document to visual surfaces so Preview / Markdown / Raw stay aligned.
 */
export function buildModeSwitchMessages(
  mode: EditorMode,
  docJson: string,
  markdownText: string,
  marpOptions?: MarpRenderOptions,
  updateEpoch?: number,
): WebviewOutboundMessage[] {
  const epochField = updateEpoch !== undefined ? { updateEpoch } : {};
  const messages: WebviewOutboundMessage[] = [
    { type: 'modeChanged', editorMode: mode, ...epochField },
  ];
  if (mode === 'preview') {
    messages.push(...buildPreviewProjectionMessages(mode, docJson, markdownText, marpOptions));
  } else if (shouldProjectDocJsonOnModeSwitch(mode)) {
    messages.push({ type: 'docUpdated', docJson, markdownText, ...epochField });
  } else {
    messages.push({ type: 'docUpdated', markdownText, ...epochField });
  }
  return messages;
}
