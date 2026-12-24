import { describe, expect, it } from 'vitest';

import { parseConfig } from './config.js';
import { config, PAGE, PERSON } from './test-helpers.js';

describe('parseConfig', () => {
  it('fills defaults', () => {
    expect(config({ listen: { port: 8091 } })).toMatchObject({
      allowed_chat_ids: [],
      ask_options: ['Approve', 'Reject'],
      listen: { host: '127.0.0.1', port: 8091 },
      path: '/messenger',
      graph_version: 'v27.0',
      api_base: 'https://graph.facebook.com',
      pending_limit: 200,
      timeout: 30_000,
      emit_sent: false,
    });
  });

  it('takes ids as strings or numbers, but no number too long to be exact', () => {
    expect(config({ chat_id: 1254459154682919 }).chat_id).toBe(PERSON);
    expect(() => config({ chat_id: Number('12544591546829191') })).toThrow(
      /chat_id: must be a person's page-scoped id \(PSID\): digits, in quotes/,
    );
    expect(() => config({ chat_id: 'miro' })).toThrow(/chat_id/);
    expect(() => config({ approvers: ['Miro P'] })).toThrow(/approvers\.0/);
    expect(() => config({ approvers: [] })).toThrow(/approvers/);
  });

  it("refuses the page's own id as a chat", () => {
    expect(() => config({ chat_id: PAGE })).toThrow(/not the Page's own id/);
    expect(() => config({ allowed_chat_ids: [PAGE] })).toThrow(/not the Page's own id/);
  });

  it('lists every missing key, and refuses an unknown one', () => {
    let message = '';
    try {
      parseConfig({ backend: 'messenger', token: 'x' });
    } catch (err) {
      message = (err as Error).message;
    }
    const keys = ['page_id', 'page_access_token', 'app_secret', 'verify_token', 'chat_id'];
    for (const key of [...keys, 'listen']) {
      expect(message).toContain(`\n  ${key}: `);
    }
    expect(message).toContain('"token"');
  });

  it('checks the version, the path and the number of options', () => {
    expect(() => config({ graph_version: '27' })).toThrow(/graph_version/);
    expect(() => config({ path: 'messenger' })).toThrow(/path/);
    const options = Array.from({ length: 14 }, (_, i) => `o${String(i)}`);
    expect(() => config({ ask_options: options })).toThrow(/ask_options/);
  });
});
