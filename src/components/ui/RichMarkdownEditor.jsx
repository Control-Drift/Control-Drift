/*
 * Copyright 2024 Control Drift Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import React, { useState, useEffect, useRef } from 'react';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import TurndownService from 'turndown';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import MarkdownRenderer, { normalizeStructuredMarkdown } from './MarkdownRenderer';

// Extend Quill's built-in CodeBlock blot to preserve fenced language tags (e.g. powershell, bash)
const Quill = ReactQuill.Quill;
if (Quill && !Quill.__controlDriftLangCodeBlockRegistered) {
    const BaseCodeBlock = Quill.import('formats/code-block');
    class LanguageCodeBlock extends BaseCodeBlock {
        static create(value) {
            const domNode = super.create(value);
            domNode.classList.add('ql-syntax');
            if (typeof value === 'string' && value.trim() && value !== 'true') {
                domNode.setAttribute('data-language', value.trim().toLowerCase());
            }
            return domNode;
        }

        static formats(domNode) {
            const lang = domNode?.getAttribute?.('data-language');
            return lang && lang.trim() ? lang.trim().toLowerCase() : true;
        }

        format(name, value) {
            if (name === this.statics.blotName && value) {
                if (typeof value === 'string' && value.trim() && value !== 'true') {
                    this.domNode.setAttribute('data-language', value.trim().toLowerCase());
                }
                return;
            }
            super.format(name, value);
        }
    }
    LanguageCodeBlock.blotName = 'code-block';
    LanguageCodeBlock.tagName = 'PRE';
    Quill.register(LanguageCodeBlock, true);
    Quill.__controlDriftLangCodeBlockRegistered = true;
}

const turndownService = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
// Disable escaping to prevent mangling of code payloads (e.g., PowerShell brackets and asterisks)
turndownService.escape = function (string) {
    return string;
};

const getSafeMarkdown = (val) => {
    if (!val) return '';
    if (typeof val === 'string') return val;
    if (Array.isArray(val)) return val.map(item => `- ${item}`).join('\n');
    return JSON.stringify(val, null, 2);
};

const convertMarkdownToQuillHtml = (markdown) => {
    let processed = normalizeStructuredMarkdown(getSafeMarkdown(markdown));
    
    // Auto-repair badly formatted Markdown lists (e.g. from AI) where unindented bullets break ordered lists.
    let lines = processed.split('\n');
    let inNumberedList = false;
    for (let i = 0; i < lines.length; i++) {
        if (/^\d+\.\s/.test(lines[i])) {
            inNumberedList = true;
        } else if (inNumberedList && /^- /.test(lines[i])) {
            lines[i] = '    ' + lines[i]; // Indent by 4 spaces to nest the bullet
        } else if (inNumberedList && !/^\s*$/.test(lines[i]) && !/^\s+-/.test(lines[i])) {
            inNumberedList = false; // Break the list state if we hit normal text
        }
    }
    
    const rawHtml = marked.parse(lines.join('\n'));
    const cleanHtml = DOMPurify.sanitize(rawHtml);
    // ReactQuill expects code blocks to have the ql-syntax class.
    // marked outputs <pre><code class="language-...">...</code></pre>.
    // Preserve any language class as data-language on <pre class="ql-syntax"> so Quill renders and round-trips it.
    return cleanHtml
        .replace(/<pre><code([^>]*)>/gi, (_, attrs) => {
            const langMatch = attrs && attrs.match(/\blanguage-([a-zA-Z0-9_+-]+)/i);
            return langMatch
                ? `<pre class="ql-syntax" data-language="${langMatch[1].toLowerCase()}" spellcheck="false">`
                : '<pre class="ql-syntax" spellcheck="false">';
        })
        .replace(/<\/code><\/pre>/gi, '</pre>')
        .replace(/<ol[^>]*>\s*<li>\s*(<br\s*\/?>)?\s*<\/li>\s*<\/ol>/gi, '');
};

const QUILL_FORMATS = [
    'header',
    'bold',
    'italic',
    'strike',
    'code',
    'list',
    'bullet',
    'blockquote',
    'code-block'
];

export default function RichMarkdownEditor({ value, onChange, placeholder, minHeight = '100px', readOnly = false, style = {} }) {
  const [internalHtml, setInternalHtml] = useState(() => {
      try {
          return convertMarkdownToQuillHtml(value);
      } catch (e) {
          return '';
      }
  });
  const quillRef = useRef(null);
  const lastSentMarkdown = useRef(value);

  useEffect(() => {
    // Only parse and update HTML if the incoming value differs from what the editor just produced.
    // This prevents the editor from stripping empty newlines or interrupting paste events.
    if (value !== lastSentMarkdown.current) {
       try {
           const quillHtml = convertMarkdownToQuillHtml(value);
           setInternalHtml(quillHtml);
           lastSentMarkdown.current = value;
       } catch (err) {
           console.error("Marked Parse Error:", err);
           setInternalHtml('');
       }
    }
  }, [value]);

  const handleChange = (content, delta, source, editor) => {
    setInternalHtml(content);
    // Only emit onChange when the user actively edits in Quill, never on programmatic mount/normalization
    if (!readOnly && onChange && source === 'user') {
       // Merge consecutive <pre class="ql-syntax"> lines that Quill splits when they share the same language,
       // then wrap in <pre><code class="language-..."> so Turndown preserves fenced language tags.
       const mergedPreContent = content.replace(
           /<\/pre>\s*<pre([^>]*)>/gi,
           (match, nextAttrs, offset, fullStr) => {
               const prevOpenIdx = fullStr.lastIndexOf('<pre', offset);
               const prevCloseIdx = prevOpenIdx >= 0 ? fullStr.indexOf('>', prevOpenIdx) : -1;
               const prevOpenTag = prevOpenIdx >= 0 && prevCloseIdx >= 0 ? fullStr.slice(prevOpenIdx, prevCloseIdx + 1) : '';
               const prevLang = (prevOpenTag.match(/data-language="([^"]*)"/i) || [])[1] || '';
               const nextLang = (nextAttrs.match(/data-language="([^"]*)"/i) || [])[1] || '';
               return prevLang === nextLang ? '\n' : match;
           }
       );
       const turndownFriendlyContent = mergedPreContent.replace(
           /<pre([^>]*)>([\s\S]*?)<\/pre>/gi,
           (_, attrs, inner) => {
               const langMatch = attrs && attrs.match(/data-language="([a-zA-Z0-9_+-]+)"/i);
               const langAttr = langMatch ? ` class="language-${langMatch[1].toLowerCase()}"` : '';
               return `<pre><code${langAttr}>${inner}</code></pre>`;
           }
       );
       const markdown = turndownService.turndown(turndownFriendlyContent);
       
       if (markdown !== lastSentMarkdown.current) {
           lastSentMarkdown.current = markdown;
           onChange(markdown);
       }
    }
  };

  const modules = React.useMemo(() => ({
    toolbar: readOnly ? false : [
      [{ 'header': [1, 2, 3, false] }],
      ['bold', 'italic', 'strike', 'code'],
      [{ 'list': 'ordered'}, { 'list': 'bullet' }],
      ['blockquote', 'code-block'],
      ['clean']
    ]
  }), [readOnly]);

  if (readOnly) {
      return (
          <div className="rich-markdown-editor read-only" style={{ ...style }}>
              <MarkdownRenderer content={value} style={{ minHeight, padding: '8px 4px' }} />
          </div>
      );
  }

  return (
    <div className="rich-markdown-editor" style={{ ...style }} onKeyDown={e => e.stopPropagation()}>
      <ReactQuill 
        ref={quillRef}
        theme="snow"
        value={internalHtml}
        onChange={handleChange}
        readOnly={false}
        modules={modules}
        formats={QUILL_FORMATS}
        placeholder={placeholder}
        style={{ minHeight, color: 'var(--text-primary)' }}
      />
    </div>
  );
}
