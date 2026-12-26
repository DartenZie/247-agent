import { describe, expect, it } from 'vitest';

import { cut, interactive, render, templateText } from './format.js';

interface Shape {
  type: string;
  body: { text: string };
  action: {
    button?: string;
    buttons?: { type: string; reply: { id: string; title: string } }[];
    sections?: { title: string; rows: { id: string; title: string }[] }[];
  };
}
const shape = (text: string, options: string[]) =>
  interactive(text, options, 'abcd') as unknown as Shape;

describe('interactive', () => {
  it('shows up to three short options as reply buttons', () => {
    expect(shape('Publish?', ['Approve', 'Reject'])).toEqual({
      type: 'button',
      body: { text: 'Publish?' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'oa:abcd:0', title: 'Approve' } },
          { type: 'reply', reply: { id: 'oa:abcd:1', title: 'Reject' } },
        ],
      },
    });
  });

  it('shows more options, a longer label or a longer text as a list', () => {
    const four = shape('Which?', ['a', 'b', 'c', 'd']);
    expect(four.type).toBe('list');
    expect(four.action.sections?.[0]?.rows).toHaveLength(4);
    expect(shape('Which?', ['x'.repeat(24), 'b']).action.sections?.[0]?.rows[0]?.title).toBe(
      'x'.repeat(24),
    );
    expect(shape('t'.repeat(1025), ['a', 'b']).type).toBe('list');
  });

  it('numbers and cuts titles that do not fit, and lists the options in full', () => {
    const long = ['Publish the page and tell everybody', 'Publish the page and tell nobody'];
    const q = shape('Go?', long);
    expect(q.type).toBe('button');
    expect(q.body.text).toBe(`Go?\n\n1. ${String(long[0])}\n2. ${String(long[1])}`);
    const titles = q.action.buttons?.map((b) => b.reply.title) ?? [];
    expect(titles).toEqual(['1. Publish the page…', '2. Publish the page…']);
    expect(titles.every((t) => t.length <= 20)).toBe(true);
  });

  it('numbers options that are not all different, since titles must be', () => {
    expect(shape('Go?', ['a', 'a']).action.buttons?.map((b) => b.reply.title)).toEqual([
      '1. a',
      '2. a',
    ]);
  });

  it('refuses a text over the limit instead of splitting a question', () => {
    expect(() => shape('t'.repeat(4097), ['a'])).toThrow(/at most 4096/);
    expect(() => shape('t'.repeat(4090), ['x'.repeat(30)])).toThrow(/at most 4096/);
  });
});

describe('texts', () => {
  it('turns HTML into WhatsApp marks and leaves the rest as typed', () => {
    expect(
      render(
        '<b>Hi</b> <i>x</i> <code>a&lt;b</code> <a href="https://x.y/?a=1&amp;b=2">doc</a>',
        'HTML',
      ),
    ).toBe('*Hi* _x_ `a<b` doc (https://x.y/?a=1&b=2)');
    expect(render('<u>x</u><br>&amp;lt;', 'HTML')).toBe('x\n&lt;');
    expect(render('*b* <b>', 'Markdown')).toBe('*b* <b>');
    expect(render('a <b> c', undefined)).toBe('a <b> c');
  });

  it('cuts without halving a surrogate pair', () => {
    expect(cut('ab😀d', 4)).toBe('ab…');
    expect(cut('abcd', 4)).toBe('abcd');
  });

  it('makes one line of a template text and keeps the options when it cuts', () => {
    expect(templateText('a\n\nb\tc')).toBe('a b c');
    const long = templateText('x'.repeat(5000), ['Approve', 'Reject']);
    expect(long.length).toBeLessThanOrEqual(900);
    expect(long).toMatch(/x… \(reply to this message with: Approve \/ Reject\)$/);
  });
});
