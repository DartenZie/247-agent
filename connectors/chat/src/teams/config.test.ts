import { describe, expect, it } from 'vitest';

import { pickBackend } from '../backends.js';
import { parseConfig, trustedServiceUrl } from './config.js';
import { APP_ID, CHAT, config, TENANT, USER } from './test-helpers.js';

const base = {
  backend: 'teams',
  app_id: APP_ID,
  app_secret: 's',
  tenant_id: TENANT,
  chat_id: CHAT,
  listen: { port: 3978 },
};

describe('config', () => {
  it('fills in the defaults and normalises GUIDs', () => {
    const cfg = config({ app_id: APP_ID.toUpperCase(), approvers: [USER.toUpperCase()] });
    expect(cfg).toMatchObject({
      app_id: APP_ID,
      approvers: [USER],
      allowed_chat_ids: [],
      path: '/teams',
      service_url: 'https://smba.trafficmanager.net/teams',
      ask_options: ['Approve', 'Reject'],
      listen: { host: '127.0.0.1', port: 0 },
    });
  });

  it.each([
    ['app_id', { app_id: 'bot' }],
    ['app_secret', { app_secret: ' ' }],
    ['tenant_id', { tenant_id: 'contoso.com' }],
    ['chat_id', { chat_id: '19:abc@thread.tacv2;messageid=17' }],
    ['chat_id', { chat_id: 'General' }],
    ['allowed_chat_ids.0', { allowed_chat_ids: ['-42'] }],
    ['approvers.0', { approvers: ['miro@contoso.com'] }],
    ['approvers', { approvers: [] }],
    ['ask_options', { ask_options: ['1', '2', '3', '4', '5', '6', '7'] }],
    ['path', { path: 'teams' }],
    ['service_url', { service_url: 'https://evil.example/teams' }],
    ['listen', { listen: undefined }],
    ['skip_auth', { skip_auth: true }],
  ])('refuses a bad %s', (key, change) => {
    expect(() => parseConfig({ ...base, ...change })).toThrow(key);
  });

  it('trusts only Microsoft hosts, over plain https', () => {
    expect(trustedServiceUrl('https://smba.trafficmanager.net/emea/x/')).toBe(
      'https://smba.trafficmanager.net/emea/x',
    );
    for (const bad of [
      'http://smba.trafficmanager.net/teams',
      'https://smba.trafficmanager.net.evil.example/teams',
      'https://smba.trafficmanager.net:8443/teams',
      'https://smba.trafficmanager.net@evil.example/teams',
      'https://u:p@smba.trafficmanager.net/teams',
      'https://evil.trafficmanager.net/teams',
      'https://smba.trafficmanager.net/teams?x=',
      'nonsense',
    ]) {
      expect(trustedServiceUrl(bad)).toBeUndefined();
    }
  });
});

it('is not mistaken for another backend', () => {
  expect(() => pickBackend({ backend: 'team' })).toThrow(/backend/);
});
