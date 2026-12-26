/**
 * People's names from the User Profile API, remembered in memory. Best effort: most apps may
 * not read them, and Meta waits only five seconds for a webhook's answer, so an event waits
 * a moment at most and otherwise goes out with a stand-in; the next one has the name.
 */
import { errorText } from '../shared/state.js';
import type { MessengerApi } from './messenger.js';

export const UNKNOWN_NAME = 'Messenger user';
const WAIT_MS = 1000;
const KEEP_MS = 24 * 3_600_000;
/** A name that could not be read is asked for again after this. */
const RETRY_MS = 3_600_000;

export class Profiles {
  private readonly known = new Map<string, { name: Promise<string>; until: number }>();

  constructor(
    private readonly api: Pick<MessengerApi, 'profileName'>,
    private readonly log: (line: string) => void,
    private readonly waitMs = WAIT_MS,
  ) {}

  /** Never rejects. Call it only for people of an allowed chat, which bounds the cache. */
  async name(psid: string): Promise<string> {
    let entry = this.known.get(psid);
    if (entry === undefined || entry.until < Date.now()) {
      entry = { name: this.lookUp(psid), until: Date.now() + KEEP_MS };
      this.known.set(psid, entry);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string>((resolve) => {
      timer = setTimeout(resolve, this.waitMs, UNKNOWN_NAME);
    });
    try {
      return await Promise.race([entry.name, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async lookUp(psid: string): Promise<string> {
    let why = 'Meta gives none';
    try {
      const name = await this.api.profileName(psid);
      if (name !== undefined) {
        return name;
      }
    } catch (err) {
      why = errorText(err);
    }
    this.log(`chat: no name for user ${psid}: ${why}`);
    const entry = this.known.get(psid);
    if (entry !== undefined) {
      entry.until = Date.now() + RETRY_MS;
    }
    return UNKNOWN_NAME;
  }
}
