/**
 * scripts/capture-fixtures.mjs end to end against a fake IS/STAG on the loopback, with
 * invented data: what it records for a password login and for a ticket, and that no
 * password, ticket or invented personal value reaches its output or its files, even when
 * the server echoes the Authorization header back.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../scripts/capture-fixtures.mjs', import.meta.url));
const USER = 'kvetav';
const PASSWORD = 'invented-Pa55word-for-a-test';
const TICKET = 'invented0ticket0for0a0test0abcdef';
const b64 = (s: string): string => Buffer.from(s).toString('base64');
const PASSWORD_AUTH = `Basic ${b64(`${USER}:${PASSWORD}`)}`;
const TICKET_AUTH = `Basic ${b64(`${TICKET}:`)}`;

const teacher = {
  ucitIdno: 61234,
  jmeno: 'Bořivoj',
  prijmeni: 'Smyšlený',
  titulPred: 'prof. MUDr.',
  titulZa: 'CSc.',
  email: 'smysleny@staff.example',
  telefon: '+420 377 000 000',
  url: 'https://www.university.example/staff/detail?personId=61234',
};
const ANSWERS: Record<string, unknown> = {
  'help/getStagUserListForActualUserV2': {
    jmeno: 'Květa',
    prijmeni: 'Vymyšlená',
    titulPred: 'Bc.',
    email: 'kveta.vymyslena@students.example',
    stagUserInfo: [{ userName: 'Z77X1234Q', role: 'ST', osCislo: 'Z77X1234Q', fakulta: 'FAV' }],
  },
  'kalendar/getAktualniObdobiInfo': { akademRokInteligentne: '2026', semestrInteligentne: 'ZS' },
  'terminy/getTerminyProStudenta': {
    termin: [{ termIdno: 7700001, ucitIdno: 61234, ucitel: teacher, osCislo: 'Z77X1234Q' }],
  },
  'predmety/getPredmetyByStudent': { predmetStudenta: [{ katedra: 'KXY', zkratka: 'ABC' }] },
  'rozvrhy/getRozvrhByStudent': {
    rozvrhovaAkce: [{ roakIdno: 400001, ucitIdno: 61234, ucitel: teacher, owner: 'SMYSLENY_B' }],
  },
  'znamky/getZnamkyByStudent': {
    student_na_predmetu: [
      { os_cislo: 'Z77X1234Q', jmeno: 'Květa', prijmeni: 'Vymyšlená', zk_ucit_idno: '61234' },
    ],
  },
  'podporaVyuky/getStavSP': { skupiny: [], bylyOdstranenyNejakeSkupiny: false },
  'predmety/getPredmetInfo': {
    katedra: 'KXY',
    zkratka: 'ABC',
    garanti: "'prof. MUDr. Bořivoj Smyšlený, CSc.'",
    garantiUcitIdno: '61234',
    pozadavky: 'Zkouší doc. Smyšlený.',
  },
};
const PERSONAL = [
  PASSWORD,
  TICKET,
  b64(`${USER}:${PASSWORD}`),
  b64(`${TICKET}:`),
  // Six bytes: the start of any Basic header for this login, the wrong password's too.
  b64(USER),
  USER,
  'Květa',
  'Vymyšlená',
  'Z77X1234Q',
  'Bořivoj',
  'Smyšlený',
  'staff.example',
  'students.example',
  'university.example',
  '61234',
  'SMYSLENY_B',
  'CSc.',
  '+420',
];

let server: Server;
let base: string;
/** The services each run called, with the authorization they sent. */
let seen: { service: string; auth: string | undefined }[] = [];

function answer(req: IncomingMessage, res: ServerResponse): void {
  const u = new URL(req.url ?? '/', 'http://127.0.0.1');
  const service = u.pathname.replace('/ws/services/rest2/', '');
  const auth = req.headers.authorization;
  seen.push({ service, auth });
  if (service === 'predmety/getPredmetyByStudent' && !u.searchParams.has('semestr')) {
    // A server that quotes the request back must not leak the credential into a file.
    res.writeHead(500, { 'content-type': 'text/plain;charset=UTF-8' });
    res.end(`Mandatory parametr was not specified: semestr (authorization: ${auth ?? '-'})`);
    return;
  }
  const open = ['kalendar/getAktualniObdobiInfo', 'predmety/getPredmetInfo'].includes(service);
  if (!open && auth !== PASSWORD_AUTH && auth !== TICKET_AUTH) {
    res.writeHead(401, {
      'content-type': 'text/plain;charset=UTF-8',
      'www-authenticate': 'Basic realm="STAGWS"',
    });
    res.end(`Unauthorized - invalid authorization data: ${auth ?? 'none'}`);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json;charset=UTF-8' });
  res.end(JSON.stringify(ANSWERS[service] ?? {}));
}

beforeAll(async () => {
  server = createServer(answer);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/ws/services/rest2`;
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
});

/** Runs the script with only the given environment; returns its output and files. */
async function capture(env: Record<string, string>) {
  const out = mkdtempSync(join(tmpdir(), 'oa-stag-capture-'));
  seen = [];
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [SCRIPT, '--out', out], {
      env: { STAG_BASE_URL: base, ...env },
      timeout: 20_000,
    });
    const files = Object.fromEntries(
      readdirSync(out).map((f) => [f, readFileSync(join(out, f), 'utf8')]),
    );
    return { output: stdout + stderr, files };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

describe('scripts/capture-fixtures.mjs', () => {
  it('records a password login, the refusals included, with nothing personal or secret', async () => {
    const { output, files } = await capture({ STAG_USERNAME: USER, STAG_PASSWORD: PASSWORD });
    expect(Object.keys(files).sort()).toEqual([
      'anonymous-help-getStagUserListForActualUserV2.json',
      'captured-predmety-getPredmetInfo-KXY-ABC.json',
      'help-getStagUserListForActualUserV2.json',
      'invalid-ticket-help-getStagUserListForActualUserV2.json',
      'kalendar-getAktualniObdobiInfo.json',
      'missing-parameter-predmety-getPredmetyByStudent.json',
      'podporaVyuky-getStavSP-mine.json',
      'podporaVyuky-getStavSP.json',
      'predmety-getPredmetyByStudent.json',
      'rozvrhy-getRozvrhByStudent-range.json',
      'rozvrhy-getRozvrhByStudent.json',
      'terminy-getTerminyProStudenta.json',
      'wrong-password-help-getStagUserListForActualUserV2.json',
      'znamky-getZnamkyByStudent.json',
    ]);
    for (const real of PERSONAL) {
      expect(output, real).not.toContain(real);
      for (const [name, text] of Object.entries(files)) {
        expect(text, `${real} in ${name}`).not.toContain(real);
      }
    }
    expect(files['missing-parameter-predmety-getPredmetyByStudent.json']).toContain(
      'authorization: Basic <credential>',
    );
    const wrong = JSON.parse(
      files['wrong-password-help-getStagUserListForActualUserV2.json'] ?? '{}',
    ) as { status: number };
    expect(wrong.status).toBe(401);
    const terms = JSON.parse(files['terminy-getTerminyProStudenta.json'] ?? '{}') as {
      query: unknown;
      body: { termin: Record<string, unknown>[] };
    };
    expect(terms.query).toEqual({ stagUser: 'A99B0001P', osCislo: 'A99B0001P', lang: 'cs' });
    expect(terms.body.termin[0]).toMatchObject({ ucitIdno: 90001, osCislo: 'A99B0001P' });
  }, 30_000);

  it('records a ticket login without a wrong password and leaves the ticket alive', async () => {
    const { output, files } = await capture({ STAG_TICKET: TICKET });
    expect(Object.keys(files)).toContain('invalid-ticket-help-getStagUserListForActualUserV2.json');
    expect(Object.keys(files)).not.toContain(
      'wrong-password-help-getStagUserListForActualUserV2.json',
    );
    expect(seen.map((s) => s.service)).not.toContain('help/invalidateTicket');
    for (const real of PERSONAL) {
      expect(output, real).not.toContain(real);
      for (const [name, text] of Object.entries(files)) {
        expect(text, `${real} in ${name}`).not.toContain(real);
      }
    }
  }, 30_000);
});
