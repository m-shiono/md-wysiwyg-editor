/**
 * Unit-test entry for esbuild bundling (runs outside VS Code Extension Host).
 * Import all unit suites so mocha registers them when this file is loaded.
 */
import './suite/unit/table-convert.test';
import './suite/unit/markdown-serializer.test';
import './suite/unit/yaml-frontmatter.test';
import './suite/unit/frontmatter-display.test';
import './suite/unit/is-marp-document.test';
import './suite/unit/frontmatter-mode-sync.test';
import './suite/unit/gfm-format-toolbar.test';
import './suite/unit/image-numbering.test';
import './suite/unit/markdown-document.test';
import './suite/unit/editor-modes.test';
import './suite/unit/editor-mode-sync.test';
import './suite/unit/editor-switch-guard.test';
import './suite/unit/contribution-id-rename.test';
import './suite/unit/reload-extension.test';
import './suite/unit/webview-update-epoch.test';
import './suite/unit/preview-rich-embed.test';
import './suite/unit/preview-mode-quality.test';
import './suite/unit/mermaid-contrast-readable.test';
import './suite/unit/mermaid-snap-style-with-source.test';
import './suite/unit/fix-mermaid-edge-styles.test';
import './suite/unit/mermaid-redux-elk-fidelity.test';
import './suite/unit/mermaid-readable-viewport.test';
import './suite/unit/native-preview-side-and-default-raw.test';
import './suite/unit/marp-render-plugins.test';
import './suite/unit/table-context-menu.test';
import './suite/unit/find-replace-widget.test';
import './suite/unit/list-indent-and-paste.test';
import './suite/unit/plantuml-support.test';
import './suite/unit/document-export.test';
import './suite/unit/katex-math.test';
import './suite/unit/table-formatter.test';
import './suite/unit/table-pipe-alignment-toggle.test';
import './suite/unit/editor-assist.test';
import './suite/unit/csv-converter.test';
import './suite/unit/backlog-converter.test';
import './suite/unit/table-csv-backlog-commands.test';
import './suite/unit/editor-mode-config.test';
import './suite/unit/table-rich-editing.test';


import './suite/unit/image-rich-editing.test';
import './suite/unit/marp-preview-manager.test';
import './suite/unit/issue-31-compat-and-security.test';
import './suite/unit/auto-sync-dirty-fix.test';
import './suite/unit/undo-redo.test';
import './suite/unit/line-numbers-and-stats.test';
import './suite/unit/document-outline.test';
import './suite/unit/link-navigation.test';
import './suite/unit/slash-commands.test';
import './suite/unit/default-preview-style-alignment.test';
import './suite/unit/search-broken-fix.test';
import './suite/unit/clipboard-copy.test';
import './suite/unit/save-and-mode-sync-regression.test';
import './suite/unit/slop-cleanup-regressions.test';
import './suite/unit/phase-a-regressions.test';
import './suite/unit/properties.test';
import './suite/unit/tier1-enhancements.test';
import './suite/unit/bug-regressions-properties.test';
