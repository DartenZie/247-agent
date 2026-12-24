import { describe, expect, it } from 'vitest';

import { escapeMarkdown, htmlToDiscord } from './format.js';

describe('escapeMarkdown', () => {
  it('keeps text from becoming markup, a masked link or a mention', () => {
    expect(escapeMarkdown('**a** _b_ `c` ~~d~~ ||e|| \\')).toBe(
      '\\*\\*a\\*\\* \\_b\\_ \\`c\\` \\~\\~d\\~\\~ \\|\\|e\\|\\| \\\\',
    );
    expect(escapeMarkdown('[bank](https://evil.example)')).toBe('\\[bank\\](https://evil.example)');
    expect(escapeMarkdown('<@123>')).toBe('\\<@123>');
    expect(escapeMarkdown('# a\n> b\n  - c\nd - e')).toBe('\\# a\n\\> b\n  \\- c\nd - e');
  });

  it('leaves links whole', () => {
    expect(escapeMarkdown('see https://x.example/a_b_c?d=1 a_b')).toBe(
      'see https://x.example/a_b_c?d=1 a\\_b',
    );
  });
});

describe('htmlToDiscord', () => {
  it('maps the common tags and escapes the text between them', () => {
    expect(htmlToDiscord('<b>Done</b>: <i>a_b</i> &lt;ok&gt; <u>u</u> <s>s</s>')).toBe(
      '**Done**: *a\\_b* \\<ok> __u__ ~~s~~',
    );
    expect(htmlToDiscord('<a href="https://x.example/?a=1&amp;b=(2)">the *log*</a><br/>x')).toBe(
      '[the \\*log\\*](https://x.example/?a=1&b=%282%29)\nx',
    );
    expect(htmlToDiscord('<blockquote>a\nb</blockquote>c')).toBe('> a\n> b\nc');
  });

  it('does not escape code, and does not let code end early', () => {
    expect(htmlToDiscord('<code>a_b</code> <pre><code class="x">*c*\n</code></pre>')).toBe(
      '`a_b` ```\n*c*\n```',
    );
    expect(htmlToDiscord('<code>a`b</code>')).toBe('`` a`b ``');
    expect(htmlToDiscord('<pre>a```b</pre>')).toBe('```\na`\u200b`\u200b`b\n```');
  });

  it('survives sloppy markup', () => {
    expect(htmlToDiscord('<b>a <i>b</b> c</i> 1 < 2')).toBe('**a *b*** c 1 \\< 2');
    expect(htmlToDiscord('<b> x </b><b></b><span>y</span>')).toBe(' **x** y');
    expect(htmlToDiscord('<a href="javascript:x">y</a>')).toBe('y');
  });
});
