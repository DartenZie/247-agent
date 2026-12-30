import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  clock,
  dateTime,
  decimal,
  examTerm,
  flag,
  int,
  listOf,
  examPeriodOf,
  period,
  person,
  pickStudent,
  plainText,
  pragueNow,
  quotedList,
  schedule,
  subjects,
  text,
  weekday,
} from './normalize.js';

const fixture = (name: string): { body: unknown } =>
  JSON.parse(readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url), 'utf8')) as {
    body: unknown;
  };

describe('readers of loose IS/STAG values', () => {
  it('unwraps {value} and trims', () => {
    expect(text({ value: ' 14.1.2027 ' })).toBe('14.1.2027');
    expect(text({ value: null })).toBeNull();
    expect(text('')).toBeNull();
    expect(text('null')).toBeNull();
    expect(text(12)).toBe('12');
    expect(text({ other: 1 })).toBeNull();
  });

  it('reads numbers and flags in their string forms', () => {
    expect(int('20')).toBe(20);
    expect(int({ value: ' 3 ' })).toBe(3);
    expect(int('')).toBeNull();
    expect(int('2.5')).toBeNull();
    expect(flag(true)).toBe(true);
    expect(flag('A')).toBe(true);
    expect(flag('N')).toBe(false);
    expect(flag('false')).toBe(false);
    expect(flag(undefined)).toBeNull();
    expect(decimal('7,5')).toBe(7.5);
    expect(decimal(18)).toBe(18);
    expect(decimal('78')).toBe(78);
    expect(decimal('A')).toBeNull();
    expect(decimal(null)).toBeNull();
  });

  it('reads clock times', () => {
    expect(clock('9:05')).toBe('09:05');
    expect(clock({ value: '10:00:00' })).toBe('10:00');
    expect(clock('25:00')).toBeNull();
    expect(clock('zítra')).toBeNull();
  });

  it('reads dates and date-times in Czech and ISO forms', () => {
    expect(dateTime({ value: '14.1.2027' })).toBe('2027-01-14');
    expect(dateTime('1.12.2026 8:00')).toBe('2026-12-01T08:00');
    expect(dateTime('12. 1. 2027 23:59:59')).toBe('2027-01-12T23:59');
    expect(dateTime('2027-01-14')).toBe('2027-01-14');
    expect(dateTime('2027-01-14T09:30:00.000+01:00')).toBe('2027-01-14T09:30');
    // Instants (zoned strings, epoch milliseconds or seconds) become Prague wall time.
    expect(dateTime('2026-10-31T23:00:00Z')).toBe('2026-11-01T00:00');
    expect(dateTime('2026-07-01T10:00:00.000Z')).toBe('2026-07-01T12:00');
    expect(dateTime(1793487600000)).toBe('2026-11-01T00:00');
    expect(dateTime('1793487600')).toBe('2026-11-01T00:00');
    expect(dateTime({ value: 1793487600000 })).toBe('2026-11-01T00:00');
    expect(dateTime('31.13.2027')).toBeNull();
    expect(dateTime('soon')).toBeNull();
  });

  it('names a teacher with titles, or passes a plain string through', () => {
    expect(
      person({ titulPred: 'doc. Ing.', jmeno: 'Jan', prijmeni: 'Testovací', titulZa: 'Ph.D.' }),
    ).toBe('doc. Ing. Jan Testovací, Ph.D.');
    expect(person({ jmeno: 'Jan', prijmeni: 'Testovací', titulZa: null })).toBe('Jan Testovací');
    expect(person('Ing. Jan Testovací')).toBe('Ing. Jan Testovací');
    expect(person({})).toBeNull();
  });

  it('maps Czech and English day names to ISO weekdays', () => {
    expect(weekday('Út')).toBe(2);
    expect(weekday(null, 'Čtvrtek')).toBe(4);
    expect(weekday('Ne')).toBe(7);
    expect(weekday('Tue')).toBe(2);
    expect(weekday('Friday')).toBe(5);
    expect(weekday('X')).toBeNull();
  });

  it('formats now as Prague wall time, summer and winter', () => {
    expect(pragueNow(new Date('2026-12-19T11:00:00Z'))).toBe('2026-12-19T12:00');
    expect(pragueNow(new Date('2027-07-01T22:30:00Z'))).toBe('2027-07-02T00:30');
  });

  it('accepts a single bean where a list is expected', () => {
    expect(listOf({ termin: { termIdno: 1 } }, 'termin')).toEqual([{ termIdno: 1 }]);
    expect(listOf([{ a: 1 }, 'x'], 'termin')).toEqual([{ a: 1 }]);
    expect(listOf({}, 'termin')).toEqual([]);
    expect(listOf(null, 'termin')).toEqual([]);
  });
});

describe('exam terms', () => {
  const now = '2026-12-19T12:00';

  it('takes the time from datum when casOd is missing, and plain strings for dates', () => {
    const t = examTerm(
      {
        termIdno: '77',
        katedra: 'KIV',
        predmet: 'UPS',
        datum: '14.1.2027 9:30',
        deadlineDatumPrihlaseni: '12.1.2027',
        obsazeni: { value: '3' },
        limit: ' 25 ',
        zapsan: 'A',
        platnost: 'A',
      },
      now,
    );
    expect(t).toMatchObject({
      id: 77,
      subject: 'KIV/UPS',
      date: '2027-01-14',
      time_from: '09:30',
      time_to: null,
      start: '2027-01-14T09:30',
      end: null,
      registration_closes: '2027-01-12',
      registration: 'open',
      occupied: 3,
      capacity: 25,
      registered: true,
      cancelled: false,
      location: null,
    });
  });

  it('treats a date-only deadline as the end of that day', () => {
    const t = (closes: string) =>
      examTerm(
        { termIdno: 1, datum: '20.1.2027', deadlineDatumPrihlaseni: closes },
        '2027-01-12T18:00',
      )?.registration;
    expect(t('12.1.2027')).toBe('open');
    expect(t('11.1.2027')).toBe('closed');
    expect(t('12.1.2027 12:00')).toBe('closed');
  });

  it('skips a bean without an id and keeps a non-numeric id as a string', () => {
    expect(examTerm({ katedra: 'KIV' }, now)).toBeNull();
    expect(examTerm({ termIdno: 'T-1' }, now)?.id).toBe('T-1');
  });

  it('marks a term whose platnost is not A as cancelled, whatever the window', () => {
    expect(examTerm({ termIdno: 1, datum: '20.1.2027', platnost: 'N' }, now)).toMatchObject({
      cancelled: true,
      registration: 'cancelled',
    });
  });
});

describe('identity', () => {
  const body = (roles: Record<string, unknown>[]) => ({
    jmeno: 'Jana',
    prijmeni: 'Testovací',
    titulPred: 'Bc.',
    email: 'j@example.invalid',
    stagUserInfo: roles,
  });

  it('picks the active student role and names the student', () => {
    expect(pickStudent(fixture('help-getStagUserListForActualUserV2.json').body)).toEqual({
      os_cislo: 'A99B0001P',
      user_name: 'A99B0001P',
      name: 'Bc. Jana Testovací',
      first_name: 'Jana',
      last_name: 'Testovací',
      email: 'jana.testovaci@example.invalid',
      faculty: 'FAV',
    });
  });

  it('skips other roles and an inactive study', () => {
    const s = pickStudent(
      body([
        { userName: 'JTEST', role: 'VY', fakulta: 'FAV', ucitIdno: 1 },
        { userName: 'JTESTST1', role: 'ST', osCislo: 'A90B0001P', fakulta: 'FAV', aktivni: 'N' },
        { userName: 'JTESTST2', role: 'ST', osCislo: 'A95N0002P', fakulta: 'FAV', aktivni: 'A' },
      ]),
    );
    expect(s).toMatchObject({
      os_cislo: 'A95N0002P',
      user_name: 'JTESTST2',
      name: 'Bc. Jana Testovací',
    });
  });

  it('picks by os_cislo, case-insensitively', () => {
    const roles = [
      { userName: 'S1', role: 'ST', osCislo: 'A90B0001P', aktivni: 'A' },
      { userName: 'S2', role: 'ST', osCislo: 'A95N0002P', aktivni: 'A' },
    ];
    expect(pickStudent(body(roles), 'a90b0001p').user_name).toBe('S1');
    expect(() => pickStudent(body(roles))).toThrow(
      'the account has 2 student roles (A90B0001P, A95N0002P); set os_cislo to pick one',
    );
    expect(() => pickStudent(body(roles), 'A00B0000X')).toThrow(
      'os_cislo A00B0000X is not a student role of this account (its student roles: A90B0001P, A95N0002P)',
    );
  });

  it('says so when the account has no student role', () => {
    expect(() => pickStudent(body([{ userName: 'T', role: 'VY' }]))).toThrow(
      'the account has no student role in IS/STAG (its roles: VY)',
    );
    expect(() => pickStudent({})).toThrow('the account has no student role in IS/STAG');
  });
});

describe('subject info texts', () => {
  it('turns HTML and Windows line ends into plain text', () => {
    expect(
      plainText(
        '<p>Zápočet:&nbsp;<b>40&nbsp;bodů</b></p><ul><li>test</li><li>projekt &amp; obhajoba</li></ul>\r\n\r\n\r\n  Zkouška&#160;ústní &#x2013; 30 min',
      ),
    ).toBe('Zápočet: 40 bodů\n\n- test\n- projekt & obhajoba\n\nZkouška ústní – 30 min');
    expect(plainText('a\r\n\r\n\r\nb\t\tc')).toBe('a\n\nb c');
    expect(plainText(' <br> ')).toBeNull();
    expect(plainText(null)).toBeNull();
  });

  it("splits IS/STAG's quoted name lists", () => {
    expect(quotedList("'doc. Dr. Ing. A B', 'Ing. C D, Ph.D.'")).toEqual([
      'doc. Dr. Ing. A B',
      'Ing. C D, Ph.D.',
    ]);
    expect(quotedList('')).toEqual([]);
    expect(quotedList(null)).toEqual([]);
  });
});

describe('subjects', () => {
  it('reads typZk and stavAbsolvovani where an installation fills them', () => {
    // ZČU returns both empty (production, 2026-12-19); the schema has them.
    expect(
      subjects({
        predmetStudenta: [
          { katedra: 'KIV', zkratka: 'UPS', typZk: 'Zkouška', stavAbsolvovani: 'A' },
          { katedra: 'KIV', zkratka: 'PIA', typZk: null, stavAbsolvovani: null },
        ],
      }).map((x) => [x.subject, x.exam_type, x.completion]),
    ).toEqual([
      ['KIV/UPS', 'Zkouška', 'A'],
      ['KIV/PIA', null, null],
    ]);
  });
});

describe('timetable', () => {
  it('lists weekly actions by weekday and time, then dated ones', () => {
    const actions = schedule(fixture('rozvrhy-getRozvrhByStudent.json').body);
    // A dated exam has no roakIdno at ZČU.
    expect(actions.map((a) => a.id)).toEqual([500001, 500002, null]);
    expect(actions[0]).toMatchObject({ weekday: 2, time_from: '10:05', time_to: '11:45' });
  });

  it('reads nekonaSe as dated notes: only "Nekoná se" on the action\'s own date cancels it', () => {
    // ZČU (2026-12-21) sends "d.m.yyyy: Koná se" on a weekly action that takes place.
    const at = (nekonaSe: unknown, datum?: string) =>
      schedule({
        rozvrhovaAkce: [
          { roakIdno: 1, nekonaSe, datum: datum === undefined ? null : { value: datum } },
        ],
      }).map((a) => ({ cancelled: a.cancelled, not_held_on: a.not_held_on }))[0];
    expect(at('3.11.2026: Koná se')).toEqual({ cancelled: false, not_held_on: [] });
    expect(at('3.11.2026: Koná se, 17.11.2026: Nekoná se; 24.11.2026: nekoná se')).toEqual({
      cancelled: false,
      not_held_on: ['2026-11-17', '2026-11-24'],
    });
    expect(at('10.2.2027: Nekoná se', '10.2.2027')).toEqual({
      cancelled: true,
      not_held_on: ['2027-02-10'],
    });
    expect(at('11.2.2027: Nekoná se', '10.2.2027')).toEqual({
      cancelled: false,
      not_held_on: ['2027-02-11'],
    });
    // A bare mark without a date: a flag, or the words alone.
    expect(at('A')).toEqual({ cancelled: true, not_held_on: [] });
    expect(at(true)).toEqual({ cancelled: true, not_held_on: [] });
    expect(at('Nekoná se')).toEqual({ cancelled: true, not_held_on: [] });
    expect(at('N')).toEqual({ cancelled: false, not_held_on: [] });
    expect(at('Koná se')).toEqual({ cancelled: false, not_held_on: [] });
    expect(at(null)).toEqual({ cancelled: false, not_held_on: [] });
  });
});

describe('the current period (a real anonymous capture)', () => {
  it('reads the academic year and semester', () => {
    expect(period(fixture('kalendar-getAktualniObdobiInfo.json').body)).toEqual({
      year: '2026',
      semester: 'ZS',
    });
    expect(period({ akademRok: '2026', obdobi: 'zkouškové' })).toBeNull();
  });

  it('names the semester whose exam period still runs', () => {
    const winter = {
      akademRok: '2026',
      akademRokInteligentne: '2026',
      semestrInteligentne: 'LS',
      posledniDenZimnihoZkouskoveho: { value: '14.2.2027' },
    };
    expect(examPeriodOf(winter, '2026-12-28')).toEqual({ year: '2026', semester: 'ZS' });
    expect(examPeriodOf(winter, '2027-02-14')).toEqual({ year: '2026', semester: 'ZS' });
    expect(examPeriodOf(winter, '2027-02-15')).toBeNull();
    // Teaching time: nothing but the current semester.
    const teaching = fixture('kalendar-getAktualniObdobiInfo.json').body;
    expect(examPeriodOf(teaching, '2026-12-21')).toBeNull();
    // The current period already points to the next academic year.
    const summer = { ...winter, akademRokInteligentne: '2027', semestrInteligentne: 'ZS' };
    expect(examPeriodOf(summer, '2027-06-10')).toEqual({ year: '2026', semester: 'LS' });
  });
});
