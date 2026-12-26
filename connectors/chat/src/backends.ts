/** Every chat service the connector speaks, one folder each; `backend:` names one. */
import { discord } from './discord/index.js';
import { googleChat } from './google-chat/index.js';
import { line } from './line/index.js';
import { matrix } from './matrix/index.js';
import { mattermost } from './mattermost/index.js';
import { messenger } from './messenger/index.js';
import type { Backend } from './shared/backend.js';
import { signal } from './signal/index.js';
import { slack } from './slack/index.js';
import { teams } from './teams/index.js';
import { telegram } from './telegram/index.js';
import { whatsapp } from './whatsapp/index.js';

export const BACKENDS: readonly Backend[] = [
  telegram,
  matrix,
  slack,
  discord,
  whatsapp,
  signal,
  teams,
  messenger,
  googleChat,
  mattermost,
  line,
];

/** The backend a config asks for; `telegram` when it names none, as before there were others. */
export function pickBackend(raw: unknown): Backend {
  const wanted =
    raw !== null && typeof raw === 'object' && 'backend' in raw ? raw.backend : 'telegram';
  const found = BACKENDS.find((b) => b.name === wanted);
  if (found === undefined) {
    throw new Error(
      `invalid chat connector config:\n  backend: must be one of ${BACKENDS.map((b) => b.name).join(', ')}`,
    );
  }
  return found;
}
