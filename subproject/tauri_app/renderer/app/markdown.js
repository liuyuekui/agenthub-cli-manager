/**
 * 轻量 Markdown 渲染（对话面板用）。
 *
 * 安全第一：先把整段原文做 HTML 转义，之后只把「已转义的文本」替换成白名单标签；
 * 任何原始 HTML 都不会被透传。链接只放行 http / https。
 *
 * 支持范围：围栏代码块（带复制按钮）、行内代码、粗体、斜体、标题、有序 / 无序列表、
 * 引用、分隔线、Markdown 链接与裸 URL。不支持：表格、图片、脚注、HTML 透传。
 */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

export function renderMarkdown(src) {
  const tokens = [];
  const stash = (html) => `\u0000${tokens.push(html) - 1}\u0000`;
  const restore = (s) => s.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[Number(i)] ?? '');

  // 先整段转义，再做结构识别（此时文本里的 "<" 都已经是 &lt;）
  let text = esc(String(src ?? '').replace(/\r\n?/g, '\n'));

  // 1) 围栏代码块 → 占位（独占一行）
  text = text.replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_, lang, code) => stash(
    `<div class="md-code"><div class="md-code-head"><span>${lang || 'code'}</span>` +
    `<button type="button" class="md-copy">复制</button></div>` +
    `<pre><code>${code.replace(/\n$/, '')}</code></pre></div>`,
  ) + '\n');

  const inline = (s) => {
    // 行内代码
    s = s.replace(/`([^`\n]+)`/g, (_, c) => stash(`<code>${c}</code>`));
    // [文本](url) —— 只放行 http/https
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
      stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
    // 裸 URL
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>"']+)/g, (_, pre, url) =>
      pre + stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`));
    // 粗体 / 斜体
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    return s;
  };

  const lines = text.split('\n');
  const out = [];
  const isBlank = (l) => /^\s*$/.test(l);
  const isHeading = (l) => /^(#{1,4})\s+/.test(l);
  const isHr = (l) => /^\s*(-{3,}|\*{3,})\s*$/.test(l);
  const isQuote = (l) => /^\s*&gt;\s?/.test(l);
  const isUl = (l) => /^\s*[-*•]\s+/.test(l);
  const isOl = (l) => /^\s*\d+[.)]\s+/.test(l);
  const isBlockStart = (l) => isBlank(l) || isHeading(l) || isHr(l) || isQuote(l) || isUl(l) || isOl(l);

  let i = 0;
  while (i < lines.length) {
    const ln = lines[i];
    if (isBlank(ln)) { i++; continue; }

    if (isHr(ln)) { out.push('<hr class="md-hr">'); i++; continue; }

    if (isHeading(ln)) {
      const m = ln.match(/^(#{1,4})\s+(.*)$/);
      out.push(`<div class="md-h md-h${m[1].length}">${inline(m[2])}</div>`);
      i++;
      continue;
    }

    if (isQuote(ln)) {
      const buf = [];
      while (i < lines.length && isQuote(lines[i])) {
        buf.push(inline(lines[i].replace(/^\s*&gt;\s?/, '')));
        i++;
      }
      out.push(`<blockquote class="md-quote">${buf.join('<br>')}</blockquote>`);
      continue;
    }

    if (isUl(ln)) {
      const items = [];
      while (i < lines.length && isUl(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*•]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    if (isOl(ln)) {
      const items = [];
      while (i < lines.length && isOl(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*\d+[.)]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="md-list">${items.join('')}</ol>`);
      continue;
    }

    // 普通段落：连续的非块起始行，换行保留为 <br>
    // 单独成行的代码块占位符直接输出（不能包进 <p>，div 不能嵌在 p 里）
    const buf = [];
    while (i < lines.length && !isBlockStart(lines[i])) {
      if (/^\u0000\d+\u0000$/.test(lines[i])) {
        if (buf.length) { out.push(`<p class="md-p">${buf.join('<br>')}</p>`); buf.length = 0; }
        out.push(lines[i]);
        i++;
        continue;
      }
      buf.push(inline(lines[i]));
      i++;
    }
    if (buf.length) out.push(`<p class="md-p">${buf.join('<br>')}</p>`);
  }

  return restore(out.join('\n'));
}
