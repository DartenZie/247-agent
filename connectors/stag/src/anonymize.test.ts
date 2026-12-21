/**
 * The capture script's anonymizer (scripts/anonymize.mjs) on invented answers laid out as
 * IS/STAG's are: every person's name, title, id, user name and page link is replaced, and
 * the same person keeps the same stand-in across answers.
 */
import { describe, expect, it } from 'vitest';

interface Anonymizer {
  learnIdentity(body: unknown, username?: string): void;
  value(v: unknown, key?: string): unknown;
  text(text: string, extra?: [string, string][]): string;
}
interface AnonymizeModule {
  createAnonymizer: () => Anonymizer;
  teachersOf: (body: unknown) => [string, string][];
  TEACHER: string;
  PERSON_URL: string;
}

// Plain JavaScript beside the script, outside this package's TypeScript sources.
const { createAnonymizer, teachersOf, TEACHER, PERSON_URL } = (await import(
  new URL('../scripts/anonymize.mjs', import.meta.url).href
)) as AnonymizeModule;

/** An answer through both passes, as the script writes it. */
const run = (a: Anonymizer, body: unknown, extra: [string, string][] = []): string =>
  a.text(JSON.stringify(a.value(body), null, 2), extra);

const IDENTITY = {
  jmeno: 'Květa',
  prijmeni: 'Vymyšlená',
  titulPred: 'Bc.',
  titulZa: null,
  email: 'kveta.vymyslena@students.example',
  stagUserInfo: [
    {
      userName: 'Z77X1234Q',
      role: 'ST',
      fakulta: 'FAV',
      ucitIdno: null,
      osCislo: 'Z77X1234Q',
      email: 'kvetav@students.example',
    },
  ],
};

/** A teacher bean as the terms and the timetable carry it. */
const teacher = (id: number, first: string, last: string) => ({
  ucitIdno: id,
  jmeno: first,
  prijmeni: last,
  titulPred: 'prof. MUDr.',
  titulZa: 'CSc.',
  platnost: 'A',
  zamestnanec: 'A',
  katedra: 'KXY',
  email: `${last.toLowerCase()}@staff.example`,
  telefon: '+420 377 000 000',
  telefon2: '+420 377 000 001',
  url: `https://www.university.example/staff/detail?personId=${String(id)}`,
  zkrBudovy: 'QQ',
  cisloMistnosti: '512',
});

const TERMS = {
  termin: [
    {
      termIdno: 7700001,
      ucitIdno: 61234,
      ucitel: teacher(61234, 'Bořivoj', 'Smyšlený'),
      predmet: 'ABC',
      katedra: 'KXY',
      osCislo: 'Z77X1234Q',
      budova: 'UQ',
      mistnost: '204',
      textDuvoduProcNelzeZapsatOdepsat: 'Zapsáno u: Bořivoj Smyšlený',
    },
  ],
};

const TIMETABLE = {
  rozvrhovaAkce: [
    {
      roakIdno: 400001,
      ucitIdno: 61234,
      ucitel: teacher(61234, 'Bořivoj', 'Smyšlený'),
      budova: 'UQ',
      mistnost: '204',
      owner: 'SMYSLENY_B',
      vsichniUciteleUcitIdno: '61234, 507788',
      vsichniUciteleJmenaTituly: 'prof. MUDr. Bořivoj Smyšlený, CSc., Ing. Alena Nesoucí',
      vsichniUcitelePrijmeni: 'Smyšlený, Nesoucí',
      kontakt: 'alena.nesouci@staff.example',
      nekonaSe: '3.11.2026: Koná se',
    },
    {
      roakIdno: null,
      ucitIdno: null,
      ucitel: null,
      owner: 'KXY_ROZVRH',
      vsichniUciteleUcitIdno: '',
    },
  ],
};

const GRADES = {
  student_na_predmetu: [
    {
      os_cislo: 'Z77X1234Q',
      jmeno: 'Květa',
      prijmeni: 'Vymyšlená',
      titul: 'Bc.',
      zk_ucit_idno: '61234',
      zk_ucit_jmeno: 'prof. MUDr. Bořivoj Smyšlený, CSc.',
      zppzk_ucit_idno: '',
      zppzk_ucit_jmeno: '',
      zk_hodnoceni: 'S',
    },
  ],
};

/** Every invented personal value above: none may survive. */
const PERSONAL = [
  'Květa',
  'Vymyšlená',
  'kveta',
  'kvetav',
  'Z77X1234Q',
  'Bořivoj',
  'Smyšlený',
  'smysleny',
  'Alena',
  'Nesoucí',
  'staff.example',
  'students.example',
  'university.example',
  'personId',
  '61234',
  '507788',
  'SMYSLENY_B',
  'KXY_ROZVRH',
  'prof. MUDr.',
  'CSc.',
  '+420',
  'QQ',
  '512',
];

describe('the capture anonymizer', () => {
  it('replaces every person in the identity, terms, timetable and grades', () => {
    const a = createAnonymizer();
    a.learnIdentity(IDENTITY, 'kvetav');
    const out = [IDENTITY, TERMS, TIMETABLE, GRADES].map((b) => run(a, b)).join('\n');
    for (const real of PERSONAL) {
      expect(out, real).not.toContain(real);
    }
    // Kept: what is not personal, and the forms of what is.
    for (const kept of ['"UQ"', '"204"', '7700001', '400001', '3.11.2026: Koná se', '"FAV"']) {
      expect(out, kept).toContain(kept);
    }
  });

  it('gives a teacher the same stand-in id in every file, keeping number or string', () => {
    const a = createAnonymizer();
    a.learnIdentity(IDENTITY);
    const terms = JSON.parse(run(a, TERMS)) as typeof TERMS;
    const timetable = JSON.parse(run(a, TIMETABLE)) as typeof TIMETABLE;
    const grades = JSON.parse(run(a, GRADES)) as typeof GRADES;
    const term = terms.termin[0];
    const action = timetable.rozvrhovaAkce[0];
    expect(term?.ucitIdno).toBe(90001);
    expect(term?.ucitel.ucitIdno).toBe(90001);
    expect(action?.ucitIdno).toBe(90001);
    expect(action?.vsichniUciteleUcitIdno).toBe('90001, 90002');
    expect(grades.student_na_predmetu[0]?.zk_ucit_idno).toBe('90001');
    // Empty and null stay as they are.
    expect(grades.student_na_predmetu[0]?.zppzk_ucit_idno).toBe('');
    expect(timetable.rozvrhovaAkce[1]?.ucitIdno).toBeNull();
    expect(timetable.rozvrhovaAkce[1]?.vsichniUciteleUcitIdno).toBe('');
  });

  it('replaces titles, page links, offices and owners, and drops phone numbers', () => {
    const a = createAnonymizer();
    const t = (JSON.parse(run(a, TERMS)) as typeof TERMS).termin[0]?.ucitel;
    expect(t).toMatchObject({
      jmeno: 'Jana',
      prijmeni: 'Testovací',
      titulPred: 'Ing.',
      titulZa: 'Ph.D.',
      email: 'student@example.invalid',
      telefon: '<redacted>',
      telefon2: '<redacted>',
      url: PERSON_URL,
      zkrBudovy: 'XX',
      cisloMistnosti: '000',
      platnost: 'A',
      katedra: 'KXY',
    });
    const owners = (JSON.parse(run(a, TIMETABLE)) as typeof TIMETABLE).rozvrhovaAkce.map(
      (x) => x.owner,
    );
    expect(owners).toEqual(['STAGUSER1', 'STAGUSER2']);
  });

  it('maps the student to the same stand-ins as the identity, also inside texts', () => {
    const a = createAnonymizer();
    a.learnIdentity(IDENTITY, 'kvetav');
    const id = JSON.parse(run(a, IDENTITY)) as typeof IDENTITY;
    expect(id).toMatchObject({
      jmeno: 'Jana',
      prijmeni: 'Testovací',
      titulPred: 'Ing.',
      titulZa: null,
      email: 'student@example.invalid',
      stagUserInfo: [{ userName: 'A99B0001P', osCislo: 'A99B0001P' }],
    });
    const query = a.value({ stagUser: 'Z77X1234Q', osCislo: 'Z77X1234Q', rok: '2026' });
    expect(query).toEqual({ stagUser: 'A99B0001P', osCislo: 'A99B0001P', rok: '2026' });
    expect(a.text('Studentka Květa Vymyšlená (Z77X1234Q), login kvetav')).toBe(
      'Studentka Jana Testovací (A99B0001P), login student-login',
    );
    // Another student, a team member, gets a number of their own.
    expect(a.value({ navrhlOsCislo: 'Z88Y0001Q' })).toEqual({ navrhlOsCislo: 'A99B0002P' });
  });

  it("replaces a subject's teachers in its lists and texts, but keeps its own page", () => {
    const body = {
      garanti: "'prof. MUDr. Bořivoj Smyšlený, CSc.'",
      garantiUcitIdno: '61234',
      cvicici: "'Ing. Alena Nesoucí (50)', 'prof. MUDr. Bořivoj Smyšlený, CSc. (50)'",
      cviciciUcitIdno: '507788, 61234',
      pozadavky: 'Zápočet uděluje Ing. Nesoucí, zkouší doc. Smyšlený.',
      predmetUrl: 'https://courses.example/abc',
    };
    const a = createAnonymizer();
    const out = JSON.parse(run(a, body, teachersOf(body))) as typeof body;
    expect(out).toEqual({
      garanti: `'${TEACHER}'`,
      garantiUcitIdno: '90001',
      cvicici: `'${TEACHER}'`,
      cviciciUcitIdno: '90002, 90001',
      pozadavky: 'Zápočet uděluje Ing. Testovací, zkouší doc. Testovací.',
      predmetUrl: 'https://courses.example/abc',
    });
  });
});
