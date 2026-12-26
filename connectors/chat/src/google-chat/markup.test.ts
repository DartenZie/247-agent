import { describe, expect, it } from 'vitest';

import { escapeMarkdown, htmlToMarkdown } from './markup.js';

describe('escapeMarkdown', () => {
  it.each([
    ['plain words, 5 % (ok).', 'plain words, 5 % (ok).'],
    ['*bold* _it_ ~5 `x`', '\\*bold\\* \\_it\\_ \\~5 \\`x\\`'],
    ['C:\\dir', 'C:\\\\dir'],
    ['[text](x) a & b | c', '\\[text\\](x) a \\& b \\| c'],
    ['# no heading', '\\# no heading'],
    ['- item\n1. first\n1.5 GB\n---', '\\- item  \n1\\. first  \n1.5 GB  \n\\---'],
    ['a\n\nb', 'a  \n\nb'],
    ['key:\n  sub: 1', 'key:  \n\u00a0\u00a0sub: 1'],
  ])('%j', (text, expected) => {
    expect(escapeMarkdown(text)).toBe(expected);
  });

  it('disarms mentions in both syntaxes', () => {
    expect(escapeMarkdown('<users/all>')).toBe('\\<\u200busers/all\\>');
    expect(escapeMarkdown('<chat-user data-user="users/all">')).toBe(
      '\\<\u200bchat-user data-user="users/all"\\>',
    );
  });

  it('keeps a URL whole and shows it as it is', () => {
    expect(escapeMarkdown('see https://x.org/a_b_c?d=*1&e=2, or')).toBe(
      'see <https://x.org/a_b_c?d=*1&e=2>, or',
    );
    expect(escapeMarkdown('<https://evil.org|https://bank.org>')).toBe(
      '\\<<https://evil.org>\\|<https://bank.org>\\>',
    );
  });
});

describe('htmlToMarkdown', () => {
  it.each([
    ['<b>Done</b>: 3*4 &lt; 13', '**Done**: 3\\*4 \\< 13'],
    ['<b>a <i>b</i></b> <s>c</s> <u>d</u>', '**a *b*** ~~c~~ <u>d</u>'],
    ['x<b> padded </b>y', 'x **padded** y'],
    ['<code>a_b*c</code>', '`a_b*c`'],
    ['<pre><code class="x">if a:\n  b_c</code></pre>', '```\nif a:\n  b_c\n```'],
    ['<a href="https://x.org/a_(b)">the [page]</a>', '[the \\[page\\]](https://x.org/a_%28b%29)'],
    ['<a href="javascript:x">no</a>', 'no'],
    ['one<br>two', 'one  \ntwo'],
    ['<b>never closed', 'never closed'],
    ['<b>a\n\nb</b>', 'a  \n\nb'],
    ['&lt;users/all&gt;', '\\<\u200busers/all\\>'],
    ['<b>x</b> - y\n- z', '**x** - y  \n\\- z'],
    ['1 < 2 </b>', '1 \\< 2'],
  ])('%j', (html, expected) => {
    expect(htmlToMarkdown(html)).toBe(expected);
  });
});
