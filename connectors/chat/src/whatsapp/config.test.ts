import { describe, expect, it } from 'vitest';

import { config, PHONE } from './test-helpers.js';

describe('whatsapp config', () => {
  it('fills the defaults and takes numbers as ids', () => {
    const c = config({ chat_id: Number(PHONE), approvers: ['US.ENT.11815799212886844830'] });
    expect(c).toMatchObject({
      chat_id: PHONE,
      api_version: 'v27.0',
      path: '/whatsapp',
      listen: { host: '127.0.0.1', port: 0 },
      ask_options: ['Approve', 'Reject'],
    });
  });

  it.each([
    [{ chat_id: '+420123456789' }, /chat_id: must be a phone number in digits/],
    [{ chat_id: 'miro' }, /chat_id/],
    [{ approvers: ['@miro'] }, /approvers\.0/],
    [{ approvers: [] }, /approvers/],
    [{ app_secret: '' }, /app_secret/],
    [{ verify_token: undefined }, /verify_token/],
    [{ phone_number_id: '+1 555' }, /numeric id/],
    [{ api_version: '27' }, /v27\.0/],
    [{ path: 'whatsapp' }, /path/],
    [{ path: '/healthz' }, /health check/],
    [{ ask_options: Array.from({ length: 11 }, (_, i) => `o${String(i)}`) }, /ask_options/],
    [{ template: { name: 'x' } }, /template\.language/],
    [{ token: 'x' }, /token/],
  ])('refuses %j', (bad, message) => {
    expect(() => config(bad)).toThrow(message);
  });
});
