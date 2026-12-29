import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as ProsemirrorNode } from "@tiptap/pm/model";

export interface SearchMatch {
  from: number;
  to: number;
}

export interface SearchQuery {
  term: string;
  matchCase: boolean;
  matchWholeWord: boolean;
  useRegex: boolean;
}

export interface SearchPluginState {
  results: SearchMatch[];
  currentIndex: number;
  decorations: DecorationSet;
  query: SearchQuery | null;
}

export const searchPluginKey = new PluginKey<SearchPluginState>("searchAndReplace");

/**
 * Advance regex.lastIndex by one full Unicode code point (2 UTF-16 code units
 * for surrogate pairs) to avoid infinite loops on zero-length `/u` matches.
 */
export function advanceRegexLastIndex(regex: RegExp, text: string): void {
  const cp = text.codePointAt(regex.lastIndex);
  regex.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
}

export function compileRegex(query: SearchQuery): RegExp | null {
  if (!query.term) {
    return null;
  }
  let pattern = query.term;
  if (!query.useRegex) {
    pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  if (query.matchWholeWord) {
    pattern = `\\b(?:${pattern})\\b`;
  }
  const flags = query.matchCase ? "gu" : "gui";
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

export function findMatchesInDoc(
  doc: ProsemirrorNode,
  regex: RegExp | null,
): SearchMatch[] {
  if (!regex) {
    return [];
  }
  const matches: SearchMatch[] = [];
  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null = null;
      while ((match = regex.exec(node.text)) !== null) {
        if (match[0].length === 0) {
          advanceRegexLastIndex(regex, node.text);
          continue;
        }
        const from = pos + match.index;
        const to = from + match[0].length;
        matches.push({ from, to });
      }
    }
  });
  return matches;
}

export function createDecorations(
  doc: ProsemirrorNode,
  matches: SearchMatch[],
  currentIndex: number,
): DecorationSet {
  if (matches.length === 0) {
    return DecorationSet.empty;
  }
  const decos = matches.map((m, index) => {
    const isCurrent = index === currentIndex;
    return Decoration.inline(m.from, m.to, {
      class: isCurrent ? "find-highlight find-highlight-current" : "find-highlight",
    });
  });
  return DecorationSet.create(doc, decos);
}

export const SearchAndReplace = Extension.create({
  name: "searchAndReplace",

  addProseMirrorPlugins() {
    return [
      new Plugin<SearchPluginState>({
        key: searchPluginKey,
        state: {
          init: () => ({
            results: [],
            currentIndex: -1,
            decorations: DecorationSet.empty,
            query: null,
          }),
          apply: (tr, prevValue, _oldState, newState) => {
            const meta = tr.getMeta(searchPluginKey) as SearchPluginState | undefined;
            if (meta) {
              return meta;
            }
            const activeQuery = prevValue.query;
            if (tr.docChanged && activeQuery?.term) {
              const regex = compileRegex(activeQuery);
              const results = findMatchesInDoc(newState.doc, regex);
              let currentIndex = prevValue.currentIndex;
              if (results.length === 0) {
                currentIndex = -1;
              } else if (currentIndex < 0) {
                currentIndex = 0;
              } else if (currentIndex >= results.length) {
                currentIndex = results.length - 1;
              }
              return {
                results,
                currentIndex,
                decorations: createDecorations(newState.doc, results, currentIndex),
                query: activeQuery,
              };
            }
            return prevValue;
          },
        },
        props: {
          decorations: (state) => {
            return searchPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
