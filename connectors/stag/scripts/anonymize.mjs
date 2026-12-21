// The anonymizer of scripts/capture-fixtures.mjs: what it replaces in an IS/STAG answer
// before the answer is written to a file. Plain JavaScript without dependencies, so the
// script runs without a build; src/anonymize.test.ts tests it with invented input.
//
// Two passes. `value` walks the answer and replaces the values of personal keys, keeping
// their JSON type: names, e-mails, titles, ids of persons (teachers, students, the staff
// who own a timetable action), links to a person's page, notes and contacts. Ids and user
// names get stable stand-ins, so the same person keeps the same stand-in across files.
// `text` then replaces the real names and numbers it has learned (from the identity, from
// person beans, from a subject's teacher lists) wherever they are left, also inside other
// values such as free texts.

/** The stand-in for a teacher's full name. */
export const TEACHER = 'Ing. Učitel Testovací, Ph.D.';
/** The stand-in for a link to a person's page. */
export const PERSON_URL = 'https://example.invalid/person';

/** Keys whose values are personal: replaced by a fixed stand-in when not empty. */
const REPLACE = {
  jmeno: 'Jana',
  prijmeni: 'Testovací',
  email: 'student@example.invalid',
  kontakt: '<contact>',
  // Titles of teachers and of the student.
  titulPred: 'Ing.',
  titulZa: 'Ph.D.',
  titul: 'Bc.',
  // A teacher's own office, in the teacher bean (the room of a class or a term is kept).
  zkrBudovy: 'XX',
  cisloMistnosti: '000',
  vsichniUciteleJmenaTituly: TEACHER,
  vsichniUciteleJmenaTitulySPodily: `${TEACHER} (100)`,
  vsichniUcitelePrijmeni: 'Testovací',
  poznamka: '<note>',
  poznamkaRozvrhare: '<note>',
  // Grades: who entered the credit and the exam.
  zk_ucit_jmeno: TEACHER,
  zppzk_ucit_jmeno: TEACHER,
  // Semester works: the teacher's evaluation, team members, proposals, uploaded files.
  opravaUcitel: TEACHER,
  opravaPoznamka: '<note>',
  opravaSouborNazev: '<file>',
  opravaSouborCesta: '<file>',
  stavPoznamka: '<note>',
  navrhDetaily: '<note>',
  navrhNazevTymu: '<team>',
  prihlTymNazev: '<team>',
  prihlTymClenove: '<team members>',
  skupAdminSkupiny: '<admin>',
  skupAdminSp: '<admin>',
  // Subject info (public, but the fixtures keep no real names).
  garanti: `'${TEACHER}'`,
  garantiSPodily: `'${TEACHER} (100)'`,
  prednasejici: `'${TEACHER}'`,
  prednasejiciSPodily: `'${TEACHER} (100)'`,
  cvicici: `'${TEACHER}'`,
  cviciciSPodily: `'${TEACHER} (100)'`,
  seminarici: `'${TEACHER}'`,
  seminariciSPodily: `'${TEACHER} (100)'`,
  examinatori: `'${TEACHER}'`,
  schvalujiciUznani: `'${TEACHER}'`,
};

/** Keys whose values are dropped. */
const DROP =
  /^(rodneCislo|rodCislo|datumNarozeni|mistoNarozeni|cisloKarty|telefon\d*|mobil\d*|fax|adresa.*|ulice|obec|psc|cisloOp|cisloPasu|bankovniUcet)$/i;
/** A teacher's id, alone or as a list: `ucitIdno`, `garantiUcitIdno`, `vsichniUciteleUcitIdno`, `zk_ucit_idno`. */
const TEACHER_ID = /(ucitidno|_ucit_idno)$/i;
/** A student's personal number: `osCislo`, `os_cislo`, `navrhlOsCislo`. */
const OS_CISLO = /os_?cislo$/i;
/** An IS/STAG user name: `userName`, `stagUser`, and `owner`, the staff login that owns a timetable action. */
const USER_NAME = /^(stagUser|owner)$|username$/i;
/** A link: to a person's page in a teacher bean (`url`), or any other but the subject's own page. */
const URL_KEY = /url$/i;
const KEEP_URL = new Set(['predmetUrl']);

const pad4 = (n) => String(n).padStart(4, '0');

export function createAnonymizer() {
  /** Stable stand-ins by kind: real value → stand-in. */
  const stable = { teacher: new Map(), os: new Map(), user: new Map() };
  /** Real strings with their stand-ins for the text pass. */
  const pairs = new Map();

  const standIn = (kind, real, make) => {
    const m = stable[kind];
    if (!m.has(real)) {
      m.set(real, make(m.size + 1));
    }
    return m.get(real);
  };
  const remember = (real, fake) => {
    if (typeof real === 'string' && real.trim().length >= 3 && !pairs.has(real.trim())) {
      pairs.set(real.trim(), fake);
    }
  };
  const teacherId = (v) => {
    if (typeof v === 'number') {
      return standIn('teacher', String(v), (n) => 90000 + n);
    }
    // One id or a list such as "12345, 23456".
    return v.replace(/\d+/g, (d) => String(standIn('teacher', d, (n) => 90000 + n)));
  };
  const osCislo = (v) => standIn('os', v, (n) => `A99B${pad4(n)}P`);
  const userName = (v) =>
    pairs.get(v) ??
    (stable.os.has(v) ? stable.os.get(v) : standIn('user', v, (n) => `STAGUSER${n}`));

  /** A bean with a surname is a person: its names are scrubbed from every text too. */
  const learnPerson = (bean) => {
    const last = typeof bean.prijmeni === 'string' ? bean.prijmeni.trim() : '';
    if (last.length < 3) {
      return;
    }
    const first = typeof bean.jmeno === 'string' ? bean.jmeno.trim() : '';
    if (first !== '') {
      remember(`${first} ${last}`, `${REPLACE.jmeno} ${REPLACE.prijmeni}`);
      remember(`${last} ${first}`, `${REPLACE.prijmeni} ${REPLACE.jmeno}`);
    }
    remember(last, REPLACE.prijmeni);
  };

  /** Replaces the values of personal keys, keeping their type and presence. */
  function value(v, key) {
    if (Array.isArray(v)) {
      return v.map((x) => value(x, key));
    }
    if (typeof v === 'object' && v !== null) {
      learnPerson(v);
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x, k)]));
    }
    if (v === null || v === undefined || key === undefined) {
      return v;
    }
    if (DROP.test(key)) {
      return '<redacted>';
    }
    const empty = typeof v === 'string' && v.trim() === '';
    if (empty || (typeof v !== 'string' && typeof v !== 'number')) {
      return v;
    }
    if (TEACHER_ID.test(key)) {
      return teacherId(v);
    }
    if (typeof v !== 'string') {
      return v;
    }
    if (OS_CISLO.test(key)) {
      return pairs.get(v) ?? osCislo(v);
    }
    if (USER_NAME.test(key)) {
      return userName(v);
    }
    if (URL_KEY.test(key) && !KEEP_URL.has(key)) {
      return PERSON_URL;
    }
    if (Object.hasOwn(REPLACE, key)) {
      return REPLACE[key];
    }
    return v;
  }

  return {
    /** Learns the account's own names, numbers and e-mails from the identity answer. */
    learnIdentity(body, username) {
      remember(username, 'student-login');
      if (typeof body !== 'object' || body === null) {
        return;
      }
      remember(body.jmeno, 'Jana');
      remember(body.prijmeni, 'Testovací');
      remember(body.email, 'student@example.invalid');
      for (const r of Array.isArray(body.stagUserInfo) ? body.stagUserInfo : []) {
        if (typeof r?.osCislo === 'string') {
          remember(r.osCislo, osCislo(r.osCislo));
        }
        if (typeof r?.userName === 'string') {
          remember(r.userName, userName(r.userName));
        }
        remember(r?.email, 'student@example.invalid');
      }
    },
    value,
    /** Replaces every learned real string, and the `extra` pairs, in `text`. */
    text(text, extra = []) {
      // Longest first, so a name inside another is not replaced half.
      const all = [...extra, ...pairs].sort((a, b) => b[0].length - a[0].length);
      return all.reduce((t, [real, fake]) => t.split(real).join(fake), text);
    },
  };
}

/** Teachers named in a subject-info answer, full names and name words, with stand-ins. */
export function teachersOf(body) {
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
      pairs.set(full, TEACHER);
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
  return [...pairs];
}
