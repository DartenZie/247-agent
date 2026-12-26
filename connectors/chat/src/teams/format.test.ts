import { describe, expect, it } from 'vitest';

import { cardBody, htmlToTeams, textActivity } from './format.js';

describe('texts', () => {
  it('sends plain text as plain, and escapes it beside a quote', () => {
    const text = '*a* <at>All</at>\n[x](y) & `z`';
    expect(textActivity(text, undefined, undefined)).toEqual({
      type: 'message',
      text,
      textFormat: 'plain',
    });
    const quoted = textActivity(text, undefined, '17');
    expect(quoted).toEqual({
      type: 'message',
      text:
        '<quoted messageId="17"/> &#42;a&#42; &#60;at&#62;All&#60;/at&#62;<br>' +
        '&#91;x&#93;(y) &#38; &#96;z&#96;',
      entities: [{ type: 'quotedReply', quotedReply: { messageId: '17' } }],
    });
  });

  it('keeps the HTML Teams has and drops the rest', () => {
    expect(
      htmlToTeams(
        '<b>1 * 2</b> <ins>u</ins> <del>d</del>\n<code>x_y</code> &lt;i&gt; <a class="c" href="https://x.example/a_b?c=1&amp;d">l</a>',
      ),
    ).toBe(
      '<b>1 &#42; 2</b> <u>u</u> <s>d</s><br>x&#95;y &lt;i&gt; <a href="https://x.example/a_b?c=1&amp;d">l</a>',
    );
    expect(htmlToTeams('<a href="javascript:x">l</a> <at>All</at> <img src="x"> a < b')).toBe(
      '<a>l</a> All  a &#60; b',
    );
  });

  it('sends Markdown as typed', () => {
    expect(textActivity('**a**', 'Markdown', undefined)).toEqual({
      type: 'message',
      text: '**a**',
      textFormat: 'extendedmarkdown',
    });
  });
});

describe('a card', () => {
  it('holds plain text in runs, one per line, where nothing is markup', () => {
    expect(cardBody('**Deploy**?\n\nsite', undefined)).toEqual([
      {
        type: 'RichTextBlock',
        spacing: 'none',
        inlines: [{ type: 'TextRun', text: '**Deploy**?' }],
      },
      { type: 'RichTextBlock', spacing: 'medium', inlines: [{ type: 'TextRun', text: 'site' }] },
    ]);
    expect(cardBody('**a**', 'Markdown')).toEqual([
      { type: 'TextBlock', text: '**a**', wrap: true },
    ]);
    expect(JSON.stringify(cardBody('<b>a &lt; b</b>', 'HTML'))).toContain('"a < b"');
  });
});
