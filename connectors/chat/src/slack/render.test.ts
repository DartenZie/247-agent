import { describe, expect, it } from 'vitest';

import { formatId, parseId, threadOf } from './ids.js';
import { closedBlocks, messageBody, questionBody, readText, slackLength } from './render.js';

const none = () => undefined;

describe('outgoing text', () => {
  it('escapes plain text and turns markup off, so nothing in it mentions anyone', () => {
    expect(messageBody('<!channel> a & *b* <@U1>', undefined)).toEqual({
      text: '&lt;!channel&gt; a &amp; *b* &lt;@U1&gt;',
      mrkdwn: false,
    });
    expect(slackLength('a&b')).toBe(7);
  });

  it('escapes a Markdown mode too, leaving its markup on', () => {
    expect(messageBody('*b* <!here>', 'Markdown')).toEqual({ text: '*b* &lt;!here&gt;' });
  });

  it('builds rich text from HTML, with a plain fallback', () => {
    const body = messageBody(
      'Hi <b>A &amp; <i>B</i></b> <a href="https://x.test/?a=1&amp;b=2">here</a>\n<pre>a &lt; b\n</pre>\n<blockquote>q</blockquote>end <!channel>',
      'HTML',
    );
    expect(body.blocks).toEqual([
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'Hi ' },
              { type: 'text', text: 'A & ', style: { bold: true } },
              { type: 'text', text: 'B', style: { bold: true, italic: true } },
              { type: 'text', text: ' ' },
              { type: 'link', url: 'https://x.test/?a=1&b=2', text: 'here' },
              { type: 'text', text: '\n' },
            ],
          },
          { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'a < b\n' }] },
          { type: 'rich_text_quote', elements: [{ type: 'text', text: 'q' }] },
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'end ' },
              { type: 'text', text: '<' },
              { type: 'text', text: '!channel>' },
            ],
          },
        ],
      },
    ]);
    expect(body.text).toContain('&lt;!channel&gt;');
  });

  it('drops a link target that is not a web or mail address', () => {
    expect(messageBody('<a href="javascript:x">t</a>', 'HTML').blocks).toEqual([
      {
        type: 'rich_text',
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 't' }] }],
      },
    ]);
  });

  it('refuses markup that is too long or empty, instead of letting Slack split it', () => {
    expect(() => messageBody('a'.repeat(4001), 'Markdown')).toThrow(/limit of 4000/);
    expect(() => messageBody('<b></b>', 'HTML')).toThrow(/empty/);
    const q = { options: ['A'], nonce: 'n' };
    expect(() => questionBody({ ...q, text: 'a'.repeat(4001), parse_mode: undefined })).toThrow(
      /limit of 4000/,
    );
    expect(() => questionBody({ ...q, text: 'a'.repeat(3001), parse_mode: 'Markdown' })).toThrow(
      /at most 3000/,
    );
  });
});

describe('questions', () => {
  it('shows literal text with its links, and one button per option', () => {
    const { text, blocks } = questionBody({
      text: 'Merge https://x.test/pr/1? <!here>',
      parse_mode: undefined,
      options: ['Approve', 'Reject'],
      nonce: 'ab',
    });
    expect(text).toBe('Merge https://x.test/pr/1? &lt;!here&gt;');
    expect(blocks).toMatchObject([
      {
        type: 'rich_text',
        elements: [
          {
            elements: [
              { type: 'text', text: 'Merge ' },
              { type: 'link', url: 'https://x.test/pr/1' },
              { type: 'text', text: '? <!here>' },
            ],
          },
        ],
      },
      {
        type: 'actions',
        elements: [
          { action_id: 'oa:0', value: 'oa:ab:0', text: { type: 'plain_text', text: 'Approve' } },
          { action_id: 'oa:1', value: 'oa:ab:1', text: { text: 'Reject' } },
        ],
      },
    ]);
  });

  it('links addresses but no names in a Markdown question', () => {
    const { blocks } = questionBody({
      text: '*Merge* https://x.test/?a=1&b=2 @here <!here>',
      parse_mode: 'Markdown',
      options: ['A'],
      nonce: 'ab',
    });
    expect(blocks[0]).toEqual({
      type: 'section',
      expand: true,
      text: {
        type: 'mrkdwn',
        verbatim: true,
        text: '*Merge* <https://x.test/?a=1&amp;b=2> @here &lt;!here&gt;',
      },
    });
  });

  it('spells options out in the message when a button cannot show one whole', () => {
    const long = 'x'.repeat(100);
    const { blocks } = questionBody({
      text: 'Which?',
      parse_mode: 'Markdown',
      options: [long, 'No'],
      nonce: 'ab',
    });
    expect(blocks.map((b) => b.type)).toEqual(['section', 'rich_text', 'actions']);
    expect(JSON.stringify(blocks[1])).toContain(long);
    const [first, second] = blocks[2]?.elements as { text: { text: string } }[];
    expect(first?.text.text).toBe(`1. ${'x'.repeat(71)}…`);
    expect(first?.text.text).toHaveLength(75);
    expect(second?.text.text).toBe('2. No');
  });

  it('closes without buttons, naming the choice only when there is one', () => {
    const blocks = [
      { type: 'section', block_id: 'b0', text: 't' },
      { type: 'actions', block_id: 'b1' },
    ];
    expect(closedBlocks(blocks, null)).toEqual([{ type: 'section', text: 't' }]);
    expect(closedBlocks(blocks, 'Yes')[1]).toMatchObject({
      type: 'context',
      elements: [{ type: 'plain_text', text: 'Recorded: Yes' }],
    });
  });
});

describe('incoming text', () => {
  it('reads links, mentions and entities as the screen shows them', () => {
    const names = (id: string) => (id === 'U1' ? 'Miro' : undefined);
    expect(readText('<@U1> <@U2> <#C1|ops> <#C2|> <!here>', names)).toBe(
      '@Miro @U2 #ops #C2 @here',
    );
    expect(readText('<https://x.test/a?b=1&amp;c=2> <https://x.test|the site>', none)).toBe(
      'https://x.test/a?b=1&c=2 the site (https://x.test)',
    );
    expect(readText('<http://x.test|x.test> <mailto:a@x.test|a@x.test>', none)).toBe(
      'x.test a@x.test',
    );
    expect(readText('&amp;lt; &lt;b&gt;', none)).toBe('&lt; <b>');
  });
});

describe('message ids', () => {
  it('round-trips, and names the thread a reply goes to', () => {
    const inThread = formatId('1700000001.000200', '1700000000.000100');
    expect(inThread).toBe('1700000000.000100/1700000001.000200');
    expect(parseId(inThread)).toEqual({ ts: '1700000001.000200', thread: '1700000000.000100' });
    expect(threadOf(inThread)).toBe('1700000000.000100');
    expect(formatId('1700000000.000100', '1700000000.000100')).toBe('1700000000.000100');
    expect(threadOf('1700000000.000100')).toBe('1700000000.000100');
    for (const bad of [1700000000.0001, '1700000000', '$e:x', '1700000000.0001', '/1.000000']) {
      expect(parseId(bad)).toBeUndefined();
    }
  });
});
