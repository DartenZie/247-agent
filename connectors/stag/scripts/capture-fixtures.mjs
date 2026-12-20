#!/usr/bin/env node
// Captures the IS/STAG responses the stag connector reads, with the caller's own login,
// as test fixtures with the personal data replaced (connectors/stag/README.md).
//
//   STAG_USERNAME=… STAG_PASSWORD=… node connectors/stag/scripts/capture-fixtures.mjs
//   STAG_TICKET=…                   node connectors/stag/scripts/capture-fixtures.mjs
//   node connectors/stag/scripts/capture-fixtures.mjs --login    # log in through the browser
//
// Options: --out <dir> (default connectors/stag/test/fixtures/captured), --no-wrong-password
// (skip the one request with a wrong password). Environment: STAG_BASE_URL (default
// https://stag-ws.zcu.cz/ws/services/rest2), STAG_OS_CISLO (pick one of several studies).
//
// The script never prints, logs or writes a password or a ticket: it prints the file names
// and HTTP statuses only, and every value it writes passes through the anonymizer.
// Exit 0 when the identity call succeeded, 1 otherwise, 2 on bad usage.

import { Buffer } from 'node:buffer';
import console from 'node:console';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
if (flag('--help') || flag('-h')) {
  console.log(
    'usage: [STAG_USERNAME=… STAG_PASSWORD=… | STAG_TICKET=…] node capture-fixtures.mjs [--login] [--out <dir>] [--no-wrong-password]',
  );
  process.exit(0);
}

const env = process.env;
const root = restRoot(env.STAG_BASE_URL ?? 'https://stag-ws.zcu.cz/ws/services/rest2');
const out = resolve(option('--out') ?? join(here, '..', 'test', 'fixtures', 'captured'));
const lang = 'cs';
const today = new Date().toISOString().slice(0, 10);

/** Keys whose values are personal: replaced by a stand-in, or dropped. */
const REPLACE = {
  jmeno: 'Jana',
  prijmeni: 'Testovací',
  email: 'student@example.invalid',
  kontakt: '<contact>',
  vsichniUciteleJmenaTituly: 'Ing. Učitel Testovací, Ph.D.',
  vsichniUciteleJmenaTitulySPodily: 'Ing. Učitel Testovací, Ph.D. (100)',
  vsichniUcitelePrijmeni: 'Testovací',
  poznamka: '<note>',
  poznamkaRozvrhare: '<note>',
  titul: 'Bc.',
  // Grades: who entered the credit and the exam.
  zk_ucit_jmeno: 'Ing. Učitel Testovací, Ph.D.',
  zppzk_ucit_jmeno: 'Ing. Učitel Testovací, Ph.D.',
  zk_ucit_idno: '90001',
  zppzk_ucit_idno: '90001',
  // Semester works: the teacher's evaluation, team members, proposals, uploaded files.
  opravaUcitel: 'Ing. Učitel Testovací, Ph.D.',
  opravaUcitIdno: 90001,
  opravaPoznamka: '<note>',
  opravaSouborNazev: '<file>',
  opravaSouborCesta: '<file>',
  stavPoznamka: '<note>',
  navrhDetaily: '<note>',
  navrhlOsCislo: 'A99B0002P',
  navrhNazevTymu: '<team>',
  prihlTymNazev: '<team>',
  prihlTymClenove: '<team members>',
  skupAdminSkupiny: '<admin>',
  skupAdminSp: '<admin>',
  // Subject info (public, but the fixtures keep no real names).
  garanti: "'Ing. Učitel Testovací, Ph.D.'",
  garantiSPodily: "'Ing. Učitel Testovací, Ph.D. (100)'",
  prednasejici: "'Ing. Učitel Testovací, Ph.D.'",
  prednasejiciSPodily: "'Ing. Učitel Testovací, Ph.D. (100)'",
  cvicici: "'Ing. Učitel Testovací, Ph.D.'",
  cviciciSPodily: "'Ing. Učitel Testovací, Ph.D. (100)'",
  seminarici: "'Ing. Učitel Testovací, Ph.D.'",
  seminariciSPodily: "'Ing. Učitel Testovací, Ph.D. (100)'",
  examinatori: "'Ing. Učitel Testovací, Ph.D.'",
  schvalujiciUznani: "'Ing. Učitel Testovací, Ph.D.'",
  garantiUcitIdno: '90001',
  prednasejiciUcitIdno: '90001',
  cviciciUcitIdno: '90001',
  seminariciUcitIdno: '90001',
  examinatoriUcitIdno: '90001',
  schvalujiciUznaniUcitIdno: '90001',
};
const DROP =
  /^(rodneCislo|rodCislo|datumNarozeni|mistoNarozeni|cisloKarty|telefon|mobil|adresa.*|ulice|obec|psc|cisloOp|cisloPasu|bankovniUcet)$/i;

/** Everything secret, scrubbed from any text before it is printed. */
const secrets = [];
/** Real names and numbers with their stand-ins, filled from the identity answer. */
let personal = [];
const hide = (text) =>
  secrets.reduce((t, s) => (s ? t.split(s).join('<credential>') : t), String(text));

let auth;
let loginTicket;
if (flag('--login')) {
  loginTicket = await browserLogin();
  secrets.push(loginTicket, b64(`${loginTicket}:`));
  auth = { kind: 'ticket', header: `Basic ${b64(`${loginTicket}:`)}` };
} else if (env.STAG_TICKET) {
  secrets.push(env.STAG_TICKET, b64(`${env.STAG_TICKET}:`));
  auth = { kind: 'ticket', header: `Basic ${b64(`${env.STAG_TICKET}:`)}` };
} else if (env.STAG_USERNAME && env.STAG_PASSWORD) {
  const pair = `${env.STAG_USERNAME}:${env.STAG_PASSWORD}`;
  secrets.push(env.STAG_PASSWORD, b64(pair));
  auth = { kind: 'password', header: `Basic ${b64(pair)}` };
} else {
  console.error(
    'capture-fixtures: set STAG_USERNAME and STAG_PASSWORD, or STAG_TICKET, or pass --login',
  );
  process.exit(2);
}

mkdirSync(out, { recursive: true });
const source = `captured with a student login from ${new URL(root).host} on ${today} by connectors/stag/scripts/capture-fixtures.mjs; personal data replaced`;

// 1. Who is logged in. Its names and numbers are what the anonymizer replaces everywhere.
const identity = await call('help/getStagUserListForActualUserV2', {}, auth.header);
if (identity.status !== 200 || typeof identity.body !== 'object' || identity.body === null) {
  save('help-getStagUserListForActualUserV2.json', identity, {});
  console.error(
    `capture-fixtures: the identity call answered ${identity.status}; nothing else captured`,
  );
  process.exit(1);
}
personal = collectPersonal(identity.body);
const roles = Array.isArray(identity.body.stagUserInfo) ? identity.body.stagUserInfo : [];
const students = roles.filter((r) => r && r.role === 'ST' && r.osCislo);
const student =
  students.find((r) => env.STAG_OS_CISLO && r.osCislo === env.STAG_OS_CISLO) ??
  students.find((r) => r.aktivni !== 'N') ??
  students[0];
save('help-getStagUserListForActualUserV2.json', identity, {});
if (student === undefined) {
  console.error('capture-fixtures: the account has no student role; nothing else captured');
  process.exit(1);
}
const who = { stagUser: student.userName ?? student.osCislo, osCislo: student.osCislo };

// 2. The current period (public), then each service the connector reads.
const periodRes = await call('kalendar/getAktualniObdobiInfo', {}, auth.header);
save('kalendar-getAktualniObdobiInfo.json', periodRes, {});
const year = String(periodRes.body?.akademRokInteligentne ?? periodRes.body?.akademRok ?? '');
const semester = String(periodRes.body?.semestrInteligentne ?? periodRes.body?.obdobi ?? 'ZS');

const reads = [
  ['terminy-getTerminyProStudenta.json', 'terminy/getTerminyProStudenta', { ...who, lang }],
  [
    'predmety-getPredmetyByStudent.json',
    'predmety/getPredmetyByStudent',
    { ...who, rok: year, semestr: semester, lang },
  ],
  [
    'rozvrhy-getRozvrhByStudent.json',
    'rozvrhy/getRozvrhByStudent',
    { ...who, rok: year, semestr: semester, lang },
  ],
  // The date form the connector sends for a range (d.m.yyyy), checked here.
  [
    'rozvrhy-getRozvrhByStudent-range.json',
    'rozvrhy/getRozvrhByStudent',
    { ...who, datumOd: czDate(today, 0), datumDo: czDate(today, 60), lang },
  ],
  // Credits and exam grades of every year (list_grades sends no year by default).
  ['znamky-getZnamkyByStudent.json', 'znamky/getZnamkyByStudent', who],
  // Semester works of the current semester: everything, then only where the student has work.
  [
    'podporaVyuky-getStavSP.json',
    'podporaVyuky/getStavSP',
    { stagUser: who.stagUser, rokVarianty: year, semestr: semester, lang },
  ],
  [
    'podporaVyuky-getStavSP-mine.json',
    'podporaVyuky/getStavSP',
    { stagUser: who.stagUser, rokVarianty: year, semestr: semester, jenKdeMamPraci: true, lang },
  ],
  // A missing mandatory parameter, to pin IS/STAG's error answer.
  ['missing-parameter-predmety-getPredmetyByStudent.json', 'predmety/getPredmetyByStudent', who],
];
const answers = {};
for (const [file, service, query] of reads) {
  answers[file] = await call(service, query, auth.header);
  save(file, answers[file], query);
}

// The public subject info of up to three of the student's subjects (no login needed).
const enrolled = answers['predmety-getPredmetyByStudent.json']?.body?.predmetStudenta;
for (const s of (Array.isArray(enrolled) ? enrolled : []).slice(0, 3)) {
  if (typeof s?.katedra !== 'string' || typeof s?.zkratka !== 'string') {
    continue;
  }
  const query = { katedra: s.katedra, zkratka: s.zkratka, rok: year, lang };
  const info = await call('predmety/getPredmetInfo', query, undefined);
  save(
    `captured-predmety-getPredmetInfo-${s.katedra}-${s.zkratka}.json`,
    info,
    query,
    teachers(info.body),
  );
}

// 3. The refusals: no login at all, an invalid ticket, and (password login) a wrong password.
save(
  'anonymous-help-getStagUserListForActualUserV2.json',
  await call('help/getStagUserListForActualUserV2', {}, undefined),
  {},
);
save(
  'invalid-ticket-help-getStagUserListForActualUserV2.json',
  await call(
    'help/getStagUserListForActualUserV2',
    {},
    `Basic ${b64('invalid-ticket-for-a-fixture:')}`,
  ),
  {},
);
if (auth.kind === 'password' && !flag('--no-wrong-password')) {
  const wrong = `Basic ${b64(`${env.STAG_USERNAME}:not-the-password-${Date.now()}`)}`;
  save(
    'wrong-password-help-getStagUserListForActualUserV2.json',
    await call('help/getStagUserListForActualUserV2', {}, wrong),
    {},
  );
}

// A ticket this script obtained is ended here; one passed in STAG_TICKET is left alone.
if (loginTicket !== undefined) {
  await call('help/invalidateTicket', { ticket: loginTicket }, undefined);
}
console.log(`capture-fixtures: done; review the files in ${out} before committing them`);

// --- helpers -----------------------------------------------------------------------------

function b64(s) {
  return Buffer.from(s).toString('base64');
}

function restRoot(url) {
  const u = url.replace(/\/+$/, '');
  if (/\/services\/rest2$/.test(u)) {
    return u;
  }
  return /\/ws$/.test(u) ? `${u}/services/rest2` : `${u}/ws/services/rest2`;
}

/** "2026-12-19" plus `days` → "19.12.2026". */
function czDate(iso, days) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCDate()}.${d.getUTCMonth() + 1}.${d.getUTCFullYear()}`;
}

/** One GET; never throws, the transport error becomes status 0. */
async function call(service, query, authorization) {
  const url = new URL(`${root}/${service}`);
  for (const [k, v] of Object.entries({ ...query, outputFormat: 'JSON' })) {
    url.searchParams.set(k, String(v));
  }
  const headers = { accept: 'application/json', 'user-agent': '247-agent' };
  if (authorization !== undefined) {
    headers.authorization = authorization;
  }
  try {
    const res = await globalThis.fetch(url, {
      headers,
      signal: globalThis.AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    let body = text;
    try {
      body = text === '' ? null : JSON.parse(text);
    } catch {
      // plain text, kept as a string
    }
    return {
      service,
      status: res.status,
      content_type: res.headers.get('content-type'),
      www_authenticate: res.headers.get('www-authenticate') ?? undefined,
      body,
    };
  } catch (err) {
    return { service, status: 0, content_type: null, body: hide(err?.cause?.message ?? err) };
  }
}

/** Writes one response envelope, anonymized, and prints its name and status. */
function save(file, res, query, extra = []) {
  const envelope = {
    source,
    service: res.service,
    query: anonymize(query),
    status: res.status,
    content_type: res.content_type,
    ...(res.www_authenticate === undefined ? {} : { www_authenticate: res.www_authenticate }),
    body: anonymize(res.body),
  };
  let text = JSON.stringify(envelope, null, 2);
  for (const [real, fake] of [...extra, ...personal]) {
    text = text.split(real).join(fake);
  }
  writeFileSync(join(out, file), `${hide(text)}\n`);
  console.log(`${String(res.status).padStart(3)} ${file}`);
}

/** Real names, numbers and e-mails from the identity answer, each with its stand-in. */
function collectPersonal(body) {
  const pairs = new Map();
  const add = (real, fake) => {
    if (typeof real === 'string' && real.trim().length >= 3 && !pairs.has(real)) {
      pairs.set(real, fake);
    }
  };
  add(env.STAG_USERNAME, 'student-login');
  add(body.jmeno, 'Jana');
  add(body.prijmeni, 'Testovací');
  add(body.email, 'student@example.invalid');
  for (const [i, r] of (Array.isArray(body.stagUserInfo) ? body.stagUserInfo : []).entries()) {
    add(r?.osCislo, `A99B${String(i + 1).padStart(4, '0')}P`);
    add(r?.userName, `STAGUSER${i + 1}`);
    add(r?.email, 'student@example.invalid');
  }
  // Longest first, so a name inside another is not replaced half.
  return [...pairs].sort((a, b) => b[0].length - a[0].length);
}

/** Teachers named in a subject-info answer, full names and surnames, with stand-ins. */
function teachers(body) {
  const pairs = new Map();
  const fields = [
    'garanti',
    'prednasejici',
    'cvicici',
    'seminarici',
    'examinatori',
    'schvalujiciUznani',
  ];
  for (const f of fields) {
    const v = typeof body?.[f] === 'string' ? body[f] : '';
    for (const [, name] of v.matchAll(/'([^']+)'/g)) {
      const full = name.replace(/\s*\(\d+\)$/, '').trim();
      pairs.set(full, 'Ing. Učitel Testovací, Ph.D.');
      const words = full
        .replace(/\b(doc|prof|Ing|Mgr|RNDr|PhDr|MUDr|JUDr|Dr|Bc|Ph\.D|CSc|Th\.D|DrSc|MBA)\.?/g, '')
        .replace(/,/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 3);
      for (const w of words) {
        pairs.set(w, 'Testovací');
      }
    }
  }
  return [...pairs].sort((a, b) => b[0].length - a[0].length);
}

/** Replaces the values of personal keys, keeping their type and presence. */
function anonymize(value, key) {
  if (Array.isArray(value)) {
    return value.map((v) => anonymize(v, key));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, anonymize(v, k)]));
  }
  if (value === null || value === undefined || key === undefined) {
    return value;
  }
  if (DROP.test(key)) {
    return '<redacted>';
  }
  if (key in REPLACE && typeof value === 'string' && value.trim() !== '') {
    return String(REPLACE[key]);
  }
  if (key in REPLACE && typeof value === 'number' && typeof REPLACE[key] === 'number') {
    return REPLACE[key];
  }
  return value;
}

/** Opens IS/STAG's login page and waits for the ticket on a local callback. */
function browserLogin() {
  const ws = root.replace(/\/services\/rest2$/, '');
  return new Promise((done, fail) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ticket = u.searchParams.get('stagUserTicket');
      if (u.pathname !== '/stag' || !ticket) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Logged in. Return to the terminal.');
      server.close();
      if (ticket === 'anonymous') {
        fail(new Error('logged in as anonymous; log in with your account'));
      } else {
        done(ticket);
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const back = `http://127.0.0.1:${server.address().port}/stag`;
      console.log('Open this address in a browser and log in with your university account:');
      console.log(`  ${ws}/login?originalURL=${encodeURIComponent(back)}&onlyMainLoginMethod=1`);
    });
  });
}
