import { describe, expect, it } from 'vitest';

import { escapeText, htmlToMarkdown, postLength, questionText, toMarkdown } from './text.js';

describe('escapeText', () => {
  it.each([
    ['**bold** `code` ~~x~~', '\\*\\*bold\\*\\* \\`code\\` \\~\\~x\\~\\~'],
    ['# title\n> quote', '\\# title\n\\> quote'],
    ['[a](https://x.y/a_b*)', '\\[a\\](https://x.y/a_b\\*)'],
    ['snake_case _it_ @user_name', 'snake_case \\_it\\_ @user_name'],
    ['https://x.y/_a_?b=~1#c_', 'https://x.y/_a_?b=~1#c_'],
    ['C:\\Users \\*', 'C:\\Users \\\\\\*'],
    ['title\n---', 'title\n\u200b---'],
    ['    a\n\tb\n  c', '\u00a0\u00a0\u00a0\u00a0a\n\u00a0\u00a0\u00a0\u00a0b\n  c'],
    ['- one\n1. two', '- one\n1. two'],
  ])('%j', (text, expected) => {
    expect(escapeText(text)).toBe(expected);
  });

  it('breaks up mass mentions, however written, and leaves people alone', () => {
    expect(escapeText('@all @Channel. @here-x @allan @miro')).toBe(
      '@\u200ball @\u200bChannel. @\u200bhere-x @allan @miro',
    );
    expect(escapeText('https://x.y/@all')).toBe('https://x.y/%40all');
  });

  it('measures the characters after escaping, an emoji as one', () => {
    expect(postLength('a*😀')).toBe(4);
  });
});

describe('toMarkdown', () => {
  it('converts HTML', () => {
    expect(
      htmlToMarkdown(
        '<b>Big </b>&amp; <i>it<b>al</b></i> 2 * 3<br><a href="https://x.y/?a=1&amp;b=(2)">a_ link</a> <u>u</u>',
      ),
    ).toBe('**Big** & *it**al*** 2 \\* 3\n[a\\_ link](https://x.y/?a=1&b=%282%29) u');
    expect(htmlToMarkdown('<pre><code class="x">a*b `c`\n</code></pre>')).toBe(
      "\n```\na*b 'c'\n```\n",
    );
  });

  it('survives broken HTML, drops a script link and disarms mentions', () => {
    expect(htmlToMarkdown('</i><b>open <a href="javascript:x">l</a> @all')).toBe(
      '**open l @\u200ball**',
    );
    expect(htmlToMarkdown('a < b <b></b>')).toBe('a < b ');
  });

  it('leaves Markdown as typed', () => {
    expect(toMarkdown('**x** @all', 'Markdown')).toBe('**x** @all');
  });
});

it('lists the options of a question under their keycaps', () => {
  expect(questionText('Go?', ['Yes*', 'No'])).toBe(
    'Go?\n\n:one: Yes\\*\n:two: No\n\nReact with an option, or reply in the thread with its text or number.',
  );
});
