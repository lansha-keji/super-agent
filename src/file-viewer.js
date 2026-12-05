import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags, highlightCode } from '@lezer/highlight';
import { search, searchKeymap, openSearchPanel } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { python } from '@codemirror/lang-python';
import { markdown } from '@codemirror/lang-markdown';
import { rust } from '@codemirror/lang-rust';
import { java } from '@codemirror/lang-java';
import { cpp } from '@codemirror/lang-cpp';
import { xml } from '@codemirror/lang-xml';

const languages = {
  js: javascript, mjs: javascript, cjs: javascript, jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }), tsx: () => javascript({ typescript: true, jsx: true }),
  html, htm: html, css, json, py: python, md: markdown, rs: rust, java,
  c: cpp, h: cpp, cpp, hpp: cpp, xml, svg: xml,
};
const colors = HighlightStyle.define([
  { tag: tags.keyword, class: 'syntax-keyword' },
  { tag: [tags.string, tags.attributeValue, tags.regexp], class: 'syntax-string' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.className], class: 'syntax-function' },
  { tag: [tags.definition(tags.variableName), tags.tagName, tags.attributeName], class: 'syntax-name' },
  { tag: [tags.number, tags.bool, tags.null], class: 'syntax-number' },
  { tag: tags.comment, class: 'syntax-comment' },
]);
export function sourceViewer(parent, text, path) {
  const language = languages[path.split('.').pop().toLowerCase()];
  const view = new EditorView({
    parent, doc: text,
    extensions: [
      EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.lineWrapping,
      EditorView.cspNonce.of('superagent-viewer'), lineNumbers(), search({ top: true }),
      keymap.of(searchKeymap), syntaxHighlighting(colors), language ? language() : [],
      EditorState.phrases.of({ Find: '查找', next: '下一个', previous: '上一个', all: '全部', 'close panel': '关闭查找' }),
    ],
  });
  return {
    destroy: () => view.destroy(),
    search: () => openSearchPanel(view),
    jump(line) {
      const number = Math.min(view.state.doc.lines, Math.max(1, line));
      view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(number).from, { y: 'center' }) });
    },
    scroller: view.scrollDOM,
  };
}

// Highlight a hunk in one parse so syntax can span multiple visible lines.
export function highlightedLines(lines,path) {
  const language=languages[path.split('.').pop().toLowerCase()];
  if (!language || !lines.length) return lines;
  const text=lines.join('\n');
  const fragments=[document.createDocumentFragment()];
  highlightCode(text,language().language.parser.parse(text),colors,(value,classes)=>{
    if (!classes) { fragments.at(-1).append(value); return; }
    const span=document.createElement('span');
    span.className=classes;
    span.textContent=value;
    fragments.at(-1).append(span);
  },()=>fragments.push(document.createDocumentFragment()));
  return fragments;
}
