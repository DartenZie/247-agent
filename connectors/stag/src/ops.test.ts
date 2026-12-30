import { existsSync, readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createStagApi, StagError, type FetchLike } from './api.js';
import { parseConfig } from './config.js';
import {
  dateOnly,
  examTerms,
  gradeKey,
  subjectInfo,
  grades,
  period,
  pickStudent,
  schedule,
  semesterWorkKey,
  semesterWorks,
  subjects,
  termKey,
  type ExamTerm,
  type Grade,
  type SemesterWork,
} from './normalize.js';
import { czDate, fetchStudent, SERVICES, StagOps } from './ops.js';

const PASSWORD = 'hunter2-stag-password';
const BASIC = Buffer.from(`student:${PASSWORD}`).toString('base64');
const TICKET = 'ticket-0123456789abcdef';
const ROOT = 'https://stag-ws.zcu.cz/ws/services/rest2';
/** 2026-12-19 12:00 in Prague. */
const NOW = new Date('2026-12-19T11:00:00Z');

interface Envelope {
  source: string;
  service: string;
  status: number;
  content_type: string | null;
  www_authenticate?: string;
  body: unknown;
}

const FIXTURES = new URL('../test/fixtures/', import.meta.url);
const load = (name: string, dir = FIXTURES): Envelope =>
  JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as Envelope;

/** An envelope as the `Response` IS/STAG would send. */
function respond(env: Pick<Envelope, 'status' | 'content_type' | 'body' | 'www_authenticate'>) {
  const headers: Record<string, string> = {};
  if (env.content_type !== null) {
    headers['content-type'] = env.content_type;
  }
  if (env.www_authenticate !== undefined) {
    headers['www-authenticate'] = env.www_authenticate;
  }
  const body =
    env.body === null || env.body === undefined
      ? null
      : typeof env.body === 'string'
        ? env.body
        : JSON.stringify(env.body);
  return new Response(body, { status: env.status, headers });
}

interface Call {
  service: string;
  query: Record<string, string>;
  headers: Record<string, string>;
}

/** A fake IS/STAG behind the injected fetch: each service answers with a fixture or a function. */
class FakeStag {
  readonly calls: Call[] = [];
  private readonly routes = new Map<string, (call: Call) => Response | Promise<Response>>([
    [SERVICES.identity, () => respond(load('help-getStagUserListForActualUserV2.json'))],
    [SERVICES.period, () => respond(load('kalendar-getAktualniObdobiInfo.json'))],
    [SERVICES.terms, () => respond(load('terminy-getTerminyProStudenta.json'))],
    [SERVICES.subjects, () => respond(load('predmety-getPredmetyByStudent.json'))],
    [SERVICES.schedule, () => respond(load('rozvrhy-getRozvrhByStudent.json'))],
    [SERVICES.grades, () => respond(load('znamky-getZnamkyByStudent.json'))],
    [SERVICES.semesterWorks, () => respond(load('podporaVyuky-getStavSP.json'))],
    [
      SERVICES.subjectInfo,
      (call) => {
        const name = `predmety-getPredmetInfo-${call.query.katedra ?? ''}-${call.query.zkratka ?? ''}.json`;
        return respond(
          existsSync(new URL(name, FIXTURES))
            ? load(name)
            : load('predmety-getPredmetInfo-unknown.json'),
        );
      },
    ],
  ]);

  on(service: string, route: (call: Call) => Response | Promise<Response>): this {
    this.routes.set(service, route);
    return this;
  }

  readonly fetch: FetchLike = (url, init) => {
    const u = new URL(url);
    const call: Call = {
      service: u.pathname.replace('/ws/services/rest2/', ''),
      query: Object.fromEntries(u.searchParams),
      headers: init.headers as Record<string, string>,
    };
    this.calls.push(call);
    const route = this.routes.get(call.service);
    return Promise.resolve(
      route === undefined ? new Response('Not Found', { status: 404 }) : route(call),
    );
  };

  config(extra: Record<string, unknown> = {}) {
    return parseConfig({ base_url: ROOT, username: 'student', password: PASSWORD, ...extra });
  }

  async ops(extra: Record<string, unknown> = {}): Promise<StagOps> {
    const config = this.config(extra);
    const api = createStagApi(config, this.fetch);
    return new StagOps(api, config, await fetchStudent(api, config), () => NOW);
  }
}

describe('start-up identity', () => {
  it('reads the student role with Basic auth, no stagUser, JSON asked for', async () => {
    const fake = new FakeStag();
    const config = fake.config();
    const student = await fetchStudent(createStagApi(config, fake.fetch), config);
    expect(student).toMatchObject({
      os_cislo: 'A99B0001P',
      user_name: 'A99B0001P',
      faculty: 'FAV',
    });
    expect(fake.calls).toEqual([
      {
        service: 'help/getStagUserListForActualUserV2',
        query: { outputFormat: 'JSON' },
        headers: expect.objectContaining({
          authorization: `Basic ${BASIC}`,
          accept: 'application/json',
          'user-agent': '247-agent',
        }) as Record<string, string>,
      },
    ]);
  });

  it('sends a ticket as the Basic user with an empty password', async () => {
    const fake = new FakeStag();
    const config = fake.config({ username: undefined, password: undefined, ticket: TICKET });
    await fetchStudent(createStagApi(config, fake.fetch), config);
    expect(fake.calls[0]?.headers.authorization).toBe(
      `Basic ${Buffer.from(`${TICKET}:`).toString('base64')}`,
    );
  });
});

describe('list_exam_terms', () => {
  it('returns every term flat, sorted by start, with the student as stagUser and osCislo', async () => {
    const fake = new FakeStag();
    const { terms } = await (await fake.ops()).listExamTerms();
    expect(fake.calls.at(-1)).toMatchObject({
      service: 'terminy/getTerminyProStudenta',
      query: { stagUser: 'A99B0001P', osCislo: 'A99B0001P', lang: 'cs', outputFormat: 'JSON' },
    });
    expect(terms.map((t) => [t.id, t.registration])).toEqual([
      [9000103, 'closed'],
      [9000101, 'open'],
      [9000104, 'cancelled'],
      [9000105, 'open'],
      [9000102, 'not_open_yet'],
    ]);
    const first = terms.find((t) => t.id === 9000101);
    expect(first).toEqual({
      key: expect.stringMatching(/^9000101@[0-9a-f]{12}$/) as string,
      id: 9000101,
      subject: 'KIV/UPS',
      department: 'KIV',
      subject_code: 'UPS',
      year: '2026',
      semester: 'ZS',
      kind: 'Zkouška',
      retake: false,
      date: '2027-01-14',
      time_from: '09:00',
      time_to: '10:30',
      start: '2027-01-14T09:00',
      end: '2027-01-14T10:30',
      building: 'UN',
      room: '303',
      location: 'UN 303',
      capacity: 20,
      occupied: 12,
      registration_opens: '2026-12-01T08:00',
      registration_closes: '2027-01-12T23:59',
      unregistration_closes: '2027-01-13T12:00',
      registration: 'open',
      registered: false,
      can_change: true,
      reason: null,
      in_queue: false,
      cancelled: false,
      teacher: 'Ing. Učitel Testovací, Ph.D.',
      note: 'Písemná část, přineste si kalkulačku.',
    } satisfies ExamTerm);
    expect(terms.find((t) => t.id === 9000105)).toMatchObject({
      occupied: 20,
      capacity: 20,
      can_change: false,
      in_queue: true,
      reason: 'Termín je plně obsazen',
    });
    expect(terms.find((t) => t.id === 9000102)).toMatchObject({ retake: true, can_change: false });
  });

  it('keeps the key when only occupancy or the student flags change', () => {
    const terms = examTerms(load('terminy-getTerminyProStudenta.json').body, '2026-12-19T12:00');
    const t = terms[1];
    if (t === undefined) {
      throw new Error('no term in the fixture');
    }
    const same = {
      ...t,
      occupied: 19,
      registered: true,
      can_change: false,
      registration: 'closed' as const,
    };
    expect(termKey(same)).toBe(t.key);
    for (const change of [
      { date: '2027-01-15' },
      { time_from: '10:00' },
      { time_to: '12:00' },
      { building: 'UL' },
      { room: 'UN305' },
      { registration_opens: '2026-12-02T08:00' },
      { registration_closes: '2027-01-11T23:59' },
      { unregistration_closes: '2027-01-12T12:00' },
      { cancelled: true },
    ]) {
      expect(termKey({ ...t, ...change }), JSON.stringify(change)).not.toBe(t.key);
    }
  });

  it('filters by subject, upcoming and registered', async () => {
    const o = await new FakeStag().ops();
    const ids = async (f: Parameters<StagOps['listExamTerms']>[0]) =>
      (await o.listExamTerms(f)).terms.map((t) => t.id);
    expect(await ids({ subject: 'KIV/UPS' })).toEqual([9000101, 9000105, 9000102]);
    expect(await ids({ subject: 'ups' })).toEqual([9000101, 9000105, 9000102]);
    expect(await ids({ registered: true })).toEqual([9000103, 9000104]);
    expect(await ids({ upcoming: true })).toEqual([9000101, 9000104, 9000105, 9000102]);
  });

  it('passes lang through', async () => {
    const fake = new FakeStag();
    await (await fake.ops({ lang: 'en' })).listExamTerms();
    expect(fake.calls.at(-1)?.query.lang).toBe('en');
  });
});

describe('list_subjects', () => {
  it('defaults to the current period, read once and cached', async () => {
    const fake = new FakeStag();
    const o = await fake.ops();
    const first = await o.listSubjects();
    await o.listSubjects();
    expect(first).toEqual({
      year: '2026',
      semester: 'ZS',
      subjects: [
        {
          subject: 'KIV/UPS',
          department: 'KIV',
          code: 'UPS',
          name: 'Úvod do počítačových sítí',
          year: '2026',
          credits: 6,
          status: 'A',
          // ZČU leaves both empty for every subject (production, 2026-12-19).
          exam_type: null,
          completion: null,
          recognized: false,
        },
        expect.objectContaining({ subject: 'KIV/PIA', status: 'B', exam_type: null }),
        expect.objectContaining({ subject: 'KMA/MA2', recognized: true }),
      ],
    });
    expect(fake.calls.map((c) => c.service)).toEqual([
      SERVICES.identity,
      SERVICES.period,
      SERVICES.subjects,
      SERVICES.subjects,
    ]);
    expect(fake.calls[2]?.query).toMatchObject({
      stagUser: 'A99B0001P',
      osCislo: 'A99B0001P',
      rok: '2026',
      semestr: 'ZS',
    });
  });

  it('takes a given year and semester without asking for the period; any is %', async () => {
    const fake = new FakeStag();
    const o = await fake.ops();
    const r = await o.listSubjects({ year: '2025', semester: 'any' });
    expect(r.semester).toBe('any');
    expect(fake.calls.map((c) => c.service)).toEqual([SERVICES.identity, SERVICES.subjects]);
    expect(fake.calls[1]?.query).toMatchObject({ rok: '2025', semestr: '%' });
  });

  it('fails clearly when the period answer has no semester', async () => {
    const fake = new FakeStag().on(SERVICES.period, () => Response.json({ obdobi: 'X' }));
    await expect((await fake.ops()).listSubjects()).rejects.toThrow(
      /no current academic year and semester in the answer; pass year and semester/,
    );
  });
});

describe('get_schedule', () => {
  it('reads the current semester by default', async () => {
    const fake = new FakeStag();
    const r = await (await fake.ops()).getSchedule();
    expect(r).toMatchObject({ year: '2026', semester: 'ZS', from: null, to: null });
    expect(r.actions[0]).toEqual({
      id: 500001,
      subject: 'KIV/UPS',
      name: 'Úvod do počítačových sítí',
      kind: 'Přednáška',
      kind_short: 'Př',
      day: 'Úterý',
      weekday: 2,
      time_from: '10:05',
      time_to: '11:45',
      week: 'Každý',
      week_from: 39,
      week_to: 51,
      date: null,
      date_from: '2026-09-22',
      date_to: '2026-12-15',
      building: 'UU',
      room: '303',
      location: 'UU 303',
      teachers: 'Ing. Učitel Testovací, Ph.D.',
      semester: 'ZS',
      // "3.11.2026: Koná se": it takes place that day.
      cancelled: false,
      not_held_on: [],
      note: null,
    });
    expect(r.actions[2]).toMatchObject({
      id: null,
      kind_short: 'Zkouška',
      date: '2027-02-10',
      cancelled: true,
      not_held_on: ['2027-02-10'],
      note: 'Termín zrušen',
    });
    expect(fake.calls.at(-1)?.query).toMatchObject({ rok: '2026', semestr: 'ZS' });
    expect(fake.calls.at(-1)?.query).not.toHaveProperty('vsechnyCasyKonani');
  });

  it('asks for a date range in Czech date form, without year and semester', async () => {
    const fake = new FakeStag();
    const r = await (await fake.ops()).getSchedule({ from: '2027-01-04', to: '2027-02-14' });
    expect(r).toMatchObject({ year: null, semester: null, from: '2027-01-04', to: '2027-02-14' });
    const q = fake.calls.at(-1)?.query;
    expect(q).toMatchObject({ datumOd: '4.1.2027', datumDo: '14.2.2027' });
    expect(q).not.toHaveProperty('rok');
    expect(fake.calls.map((c) => c.service)).not.toContain(SERVICES.period);
  });

  it('wants from and to together, and every date of an action with all_dates', async () => {
    const fake = new FakeStag();
    const o = await fake.ops();
    await expect(o.getSchedule({ from: '2027-01-04' })).rejects.toThrow(
      'get_schedule: pass from and to together',
    );
    await o.getSchedule({ year: '2026', semester: 'LS', all_dates: true });
    expect(fake.calls.at(-1)?.query).toMatchObject({
      rok: '2026',
      semestr: 'LS',
      vsechnyCasyKonani: 'true',
    });
    expect(czDate('2027-11-05')).toBe('5.11.2027');
    expect(() => czDate('5.11.2027')).toThrow('not a date (YYYY-MM-DD): 5.11.2027');
  });
});

describe('whoami', () => {
  it('asks IS/STAG again and returns the same student', async () => {
    const fake = new FakeStag();
    const me = await (await fake.ops()).whoami();
    expect(me).toEqual({
      os_cislo: 'A99B0001P',
      user_name: 'A99B0001P',
      name: 'Bc. Jana Testovací',
      first_name: 'Jana',
      last_name: 'Testovací',
      email: 'jana.testovaci@example.invalid',
      faculty: 'FAV',
    });
    expect(fake.calls.filter((c) => c.service === SERVICES.identity)).toHaveLength(2);
  });
});

/** The error an op throws when IS/STAG answers the terms service with `res`. */
async function failure(
  res: () => Response | Promise<Response>,
  extra: Record<string, unknown> = {},
): Promise<StagError> {
  const fake = new FakeStag();
  const o = await fake.ops(extra);
  fake.on(SERVICES.terms, res);
  const err = await o.listExamTerms().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StagError);
  return err as StagError;
}

describe('list_grades', () => {
  it('reads every year by default, one row per subject with credit and exam side by side', async () => {
    const fake = new FakeStag();
    const res = await (await fake.ops()).listGrades();
    expect(fake.calls.at(-1)).toMatchObject({
      service: 'znamky/getZnamkyByStudent',
      query: { stagUser: 'A99B0001P', osCislo: 'A99B0001P', outputFormat: 'JSON' },
    });
    expect(fake.calls.at(-1)?.query).not.toHaveProperty('rok');
    expect(res.year).toBe('any');
    expect(res.semester).toBe('any');
    expect(res.grades.map((g) => g.subject)).toEqual(['KIV/PIA', 'KIV/UPS', 'KMA/MA2', 'KTV/TV1']);
    const ma2 = res.grades.find((g) => g.subject === 'KMA/MA2');
    expect(ma2).toEqual({
      key: expect.stringMatching(/^KMA\/MA2\/2026\/ZS@[0-9a-f]{12}$/) as string,
      subject: 'KMA/MA2',
      department: 'KMA',
      code: 'MA2',
      year: '2026',
      semester: 'ZS',
      credit_type: null,
      credit_result: 'S',
      credit_date: '2026-12-10',
      credit_attempt: 1,
      credit_teacher: 'Ing. Učitel Testovací, Ph.D.',
      credit_recognized: false,
      exam_type: '1|2|3|4',
      exam_result: '2',
      exam_date: '2026-12-18',
      exam_attempt: 1,
      exam_points: 78,
      exam_teacher: 'Ing. Učitel Testovací, Ph.D.',
      completion: 'A',
      recognized: false,
    } satisfies Grade);
    const pia = res.grades.find((g) => g.subject === 'KIV/PIA');
    expect(pia).toMatchObject({
      credit_result: null,
      credit_date: null,
      exam_result: null,
      completion: 'S',
    });
    expect(res.grades.find((g) => g.subject === 'KTV/TV1')).toMatchObject({
      exam_type: 'S|N',
      exam_result: 'S',
      completion: 'A',
    });
  });

  it('filters by year, semester and subject', async () => {
    const fake = new FakeStag();
    const ops = await fake.ops();
    await ops.listGrades({ year: '2025', semester: 'LS', subject: 'kiv/ups' });
    expect(fake.calls.at(-1)?.query).toMatchObject({
      rok: '2025',
      semestr: 'LS',
      pracZkr: 'KIV',
      zkrPredm: 'UPS',
    });
    await ops.listGrades({ subject: 'UPS' });
    expect(fake.calls.at(-1)?.query).toMatchObject({ zkrPredm: 'UPS' });
    expect(fake.calls.at(-1)?.query).not.toHaveProperty('pracZkr');
  });

  it('the key changes with a credit, a grade, an attempt or points, not with a teacher', async () => {
    const [g] = (await (await new FakeStag().ops()).listGrades()).grades.filter(
      (x) => x.subject === 'KIV/PIA',
    );
    if (g === undefined) {
      throw new Error('fixture has no KIV/PIA');
    }
    const { key, ...rest } = g;
    expect(gradeKey(rest)).toBe(key);
    expect(gradeKey({ ...rest, credit_teacher: 'Someone Else' })).toBe(key);
    expect(gradeKey({ ...rest, credit_type: 'S|N', exam_type: 'S|N' })).toBe(key);
    expect(gradeKey({ ...rest, completion: 'A' })).toBe(key);
    for (const change of [
      { credit_result: 'S' },
      { credit_result: 'N' },
      { credit_date: '2026-12-20' },
      { credit_attempt: 2 },
      { exam_result: '1' },
      { exam_result: '4' },
      { exam_date: '2027-01-14' },
      { exam_attempt: 2 },
      { exam_points: 91 },
    ]) {
      expect(gradeKey({ ...rest, ...change }), JSON.stringify(change)).not.toBe(key);
    }
  });
});

describe('list_semester_works', () => {
  it('asks for the current period with lang, one item per block, by deadline', async () => {
    const fake = new FakeStag();
    const res = await (await fake.ops()).listSemesterWorks();
    expect(fake.calls.at(-1)).toMatchObject({
      service: 'podporaVyuky/getStavSP',
      query: { stagUser: 'A99B0001P', rokVarianty: '2026', semestr: 'ZS', lang: 'cs' },
    });
    expect(fake.calls.at(-1)?.query).not.toHaveProperty('jenKdeMamPraci');
    expect(fake.calls.at(-1)?.query).not.toHaveProperty('osCislo');
    expect(res).toMatchObject({ year: '2026', semester: 'ZS' });
    expect(res.works.map((w) => w.id)).toEqual([
      '7002/82001/-',
      '7001/81002/-',
      '7001/81001/880001',
    ]);
    expect(res.works.find((w) => w.id === '7001/81001/880001')).toEqual({
      key: expect.stringMatching(/^7001\/81001\/880001@[0-9a-f]{12}$/) as string,
      id: '7001/81001/880001',
      subject: 'KIV/UPS',
      group: 'UPS – semestrální práce',
      block: 'Semestrální práce',
      block_type: 'T',
      mandatory: true,
      topic: 'Síťová hra pro více hráčů',
      topic_id: 880001,
      registration_opens: '2026-10-01T08:00',
      registration_closes: '2026-10-31T23:59',
      registered: true,
      submit_from: '2026-11-01T00:00',
      submit_until: '2027-01-10T23:59',
      submit_late_until: '2027-01-24T23:59',
      submit_resit_until: null,
      can_submit: true,
      submissions: 1,
      state: 'ODEVZDANO',
      state_text: 'Práce odevzdána, čeká na opravu',
      points: null,
      max_points: 40,
      result: null,
      evaluated_at: null,
      teacher: null,
      min_points: null,
      max_submissions: 3,
      group_points: null,
      group_max_points: 40,
      group_min_points: 20,
      group_passed: false,
    } satisfies SemesterWork);
  });

  it('reads block deadlines, an epoch instant in Prague time, and the block evaluation', async () => {
    const { works } = await (await new FakeStag().ops()).listSemesterWorks();
    expect(works.find((w) => w.id === '7001/81002/-')).toMatchObject({
      topic: null,
      registered: null,
      submit_from: '2026-11-01T00:00',
      submit_until: '2027-01-08T23:59',
      state: 'NEODEVZDANO',
      state_text: 'Neodevzdáno',
      max_points: 10,
      min_points: 5,
      max_submissions: 2,
    });
    expect(works.find((w) => w.id === '7002/82001/-')).toMatchObject({
      subject: 'KIV/PIA',
      submit_until: '2026-11-30T23:59',
      state: 'OHODNOCENO',
      points: 18,
      max_points: 20,
      result: 'A',
      evaluated_at: '2026-12-05T14:20',
      teacher: 'Ing. Učitel Testovací, Ph.D.',
      group_points: 18,
      group_max_points: 20,
      group_min_points: 10,
      group_passed: true,
    });
  });

  // The answer of 2026-12-28, the day after the last teaching day of the winter semester.
  const winterExams = {
    obdobi: 'ZP',
    akademRok: '2026',
    semestrInteligentne: 'LS',
    akademRokInteligentne: '2026',
    posledniDenZimnihoZkouskoveho: { value: '14.2.2027' },
  };

  it('still reads the winter semester during its exam period', async () => {
    const fake = new FakeStag()
      .on(SERVICES.period, () => Response.json(winterExams))
      .on(SERVICES.semesterWorks, (call) =>
        call.query.semestr === 'ZS'
          ? respond(load('podporaVyuky-getStavSP.json'))
          : Response.json({ skupiny: [] }),
      );
    const res = await (await fake.ops()).listSemesterWorks();
    expect(res).toMatchObject({
      year: '2026',
      semester: 'LS',
      periods: [
        { year: '2026', semester: 'ZS' },
        { year: '2026', semester: 'LS' },
      ],
    });
    expect(res.works).toHaveLength(3);
  });

  it('sorts the works of both semesters together by deadline', async () => {
    const fake = new FakeStag().on(SERVICES.period, () => Response.json(winterExams));
    const { works } = await (await fake.ops()).listSemesterWorks();
    const due = works.map((w) => w.submit_until ?? '9999');
    expect(works).toHaveLength(6);
    expect(due).toEqual([...due].sort());
  });

  it('reads one semester when the caller names it', async () => {
    const fake = new FakeStag().on(SERVICES.period, () => Response.json(winterExams));
    const res = await (await fake.ops()).listSemesterWorks({ semester: 'LS' });
    expect(res.periods).toEqual([{ year: '2026', semester: 'LS' }]);
    expect(fake.calls.filter((c) => c.service === SERVICES.semesterWorks)).toHaveLength(1);
  });

  it('takes year, semester, subject and only_mine', async () => {
    const fake = new FakeStag();
    await (
      await fake.ops({ lang: 'en' })
    ).listSemesterWorks({ year: '2025', semester: 'LS', subject: 'KIV/UPS', only_mine: true });
    expect(fake.calls.at(-1)?.query).toMatchObject({
      rokVarianty: '2025',
      semestr: 'LS',
      pracZkr: 'KIV',
      zkrPredm: 'UPS',
      jenKdeMamPraci: 'true',
      lang: 'en',
    });
    expect(fake.calls.some((c) => c.service === SERVICES.period)).toBe(false);
  });

  it('the key changes with a deadline, the state or the result, not with the submission count', async () => {
    const [w] = (await (await new FakeStag().ops()).listSemesterWorks()).works;
    if (w === undefined) {
      throw new Error('fixture has no work');
    }
    const { key, ...rest } = w;
    expect(semesterWorkKey(rest)).toBe(key);
    expect(semesterWorkKey({ ...rest, submissions: 9, can_submit: false, teacher: 'X' })).toBe(key);
    // The group fields are new outputs; the key stays as it was.
    expect(semesterWorkKey({ ...rest, group_points: 30, group_passed: true, min_points: 1 })).toBe(
      key,
    );
    for (const change of [
      { submit_until: '2027-01-17T23:59' },
      { submit_late_until: '2027-01-31T23:59' },
      { state: 'ODEVZDANO' },
      { points: 12 },
      { result: 'N' },
      { topic: 'Jiné téma' },
    ]) {
      expect(semesterWorkKey({ ...rest, ...change }), JSON.stringify(change)).not.toBe(key);
    }
  });

  it('an empty answer is no works', () => {
    expect(semesterWorks({ skupiny: [], bylyOdstranenyNejakeSkupiny: false })).toEqual([]);
    expect(semesterWorks(null)).toEqual([]);
    expect(grades({})).toEqual([]);
  });

  it('IS/STAG wants lang: without it the service answers 500, final', async () => {
    const err = await failure(() => respond(load('missing-parameter-podporaVyuky-getStavSP.json')));
    expect(err.message).toMatch(/Mandatory parametr was not specified: lang \(500\)$/);
    expect(err.transient).toBe(false);
    expect(
      (await failure(() => respond(load('anonymous-podporaVyuky-getStavSP.json')))).status,
    ).toBe(401);
    expect(
      (await failure(() => respond(load('anonymous-znamky-getZnamkyByStudent.json')))).status,
    ).toBe(401);
  });
});

describe('get_subject_info', () => {
  it('asks the public service for the subject and the current year only, nothing personal', async () => {
    const fake = new FakeStag();
    const info = await (await fake.ops()).getSubjectInfo({ subject: 'kiv/su' });
    expect(fake.calls.at(-1)).toMatchObject({
      service: 'predmety/getPredmetInfo',
      query: { katedra: 'KIV', zkratka: 'SU', rok: '2026', lang: 'cs', outputFormat: 'JSON' },
    });
    expect(Object.keys(fake.calls.at(-1)?.query ?? {}).sort()).toEqual([
      'katedra',
      'lang',
      'outputFormat',
      'rok',
      'zkratka',
    ]);
    expect(info).toMatchObject({
      subject: 'KIV/SU',
      department: 'KIV',
      code: 'SU',
      year: '2026',
      name: 'Strojové učení',
      credits: 6,
      taught: true,
      taught_winter: true,
      taught_summer: false,
      exam_type: 'Zkouška',
      credit_before_exam: true,
      exam_form: 'Kombinovaná',
      grading_scale: '1|2|3|4',
      credit_scale: 'S|N',
      languages: ['Čeština'],
      lectures: '3 HOD/TYD',
      practicals: '2 HOD/TYD',
      seminars: null,
      guarantors: ['Ing. UčitelA Testovací, Ph.D.'],
      lecturers: ['Ing. UčitelA Testovací, Ph.D.'],
      tutors: ['Ing. UčitelA Testovací, Ph.D.', 'Ing. UčitelB Testovací, Ph.D.'],
      teachers: ['Ing. UčitelA Testovací, Ph.D.', 'Ing. UčitelB Testovací, Ph.D.'],
      url: null,
      // ZČU's QRAM placeholder is not information.
      assessment_methods: null,
      truncated: false,
    });
    expect(info.requirements).toMatch(
      /^Student má nárok na zápočet tehdy, jestliže získá na cvičeních dostatečný počet bodů/,
    );
    expect(info.requirements).not.toMatch(/\r| {2}|\n{3}/);
    expect(info.overview?.length).toBeGreaterThan(2000);
  });

  it('reads the real forms of an exam course, a credit-only course and a language course', async () => {
    const ops = await new FakeStag().ops();
    const pick = (i: Awaited<ReturnType<StagOps['getSubjectInfo']>>) => [
      i.subject,
      i.exam_type,
      i.credit_before_exam,
      i.exam_form,
      i.grading_scale,
      i.credit_scale,
      i.taught_winter,
      i.taught_summer,
      i.languages,
    ];
    const rows = [];
    for (const subject of ['KIV/DB2', 'KMA/MSM', 'KIV/TSP1', 'UJP/AC2']) {
      rows.push(pick(await ops.getSubjectInfo({ subject, year: '2026' })));
    }
    expect(rows).toEqual([
      ['KIV/DB2', 'Zkouška', true, 'Kombinovaná', '1|2|3|4', 'S|N', false, true, ['Čeština']],
      ['KMA/MSM', 'Zkouška', true, 'Kombinovaná', '1|2|3|4', 'S|N', true, false, ['Čeština']],
      ['KIV/TSP1', 'Zápočet', false, 'Kombinovaná', 'S|N', null, false, true, ['Čeština']],
      ['UJP/AC2', 'Zápočet', false, null, 'S|N', null, false, true, ['Angličtina']],
    ]);
  });

  it('cuts long texts to max_chars and says so', async () => {
    const info = await (
      await new FakeStag().ops()
    ).getSubjectInfo({
      subject: 'KIV/SU',
      year: '2026',
      max_chars: 200,
    });
    expect(info.truncated).toBe(true);
    expect(info.overview?.length).toBeLessThanOrEqual(200);
    expect(info.overview?.endsWith('…')).toBe(true);
    expect(info.annotation?.length).toBeLessThanOrEqual(200);
  });

  it('an unknown subject (IS/STAG answers 204) is a final error naming it', async () => {
    const err = await (
      await new FakeStag().ops()
    )
      .getSubjectInfo({ subject: 'KIV/NEEXISTUJE9', year: '2026' })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(StagError);
    expect((err as StagError).message).toBe(
      'predmety/getPredmetInfo: no subject KIV/NEEXISTUJE9 in IS/STAG for the academic year 2026 (404)',
    );
    expect((err as StagError).transient).toBe(false);
  });

  it('a subject without a department fails before any request', async () => {
    const fake = new FakeStag();
    const ops = await fake.ops();
    const before = fake.calls.length;
    await expect(ops.getSubjectInfo({ subject: 'SU' })).rejects.toThrow(
      /subject must be <department>\/<code>, such as KIV\/SU; got SU/,
    );
    expect(fake.calls).toHaveLength(before);
    const missing = load('missing-parameter-predmety-getPredmetInfo.json');
    expect(missing.status).toBe(500);
  });

  it('an empty or odd body is no subject', () => {
    expect(subjectInfo(null)).toBeNull();
    expect(subjectInfo({})).toBeNull();
    expect(subjectInfo([])).toBeNull();
  });
});

/** No credential in any form: the password, the ticket, the Basic header value. */
function expectNoCredential(err: Error): void {
  const all = `${err.message}\n${err.stack ?? ''}\n${String((err.cause as Error | undefined)?.message)}`;
  for (const secret of [PASSWORD, BASIC, TICKET, Buffer.from(`${TICKET}:`).toString('base64')]) {
    expect(all).not.toContain(secret);
  }
}

describe('errors', () => {
  it('a wrong password at start fails with the cause named, final, no credential', async () => {
    const fake = new FakeStag().on(SERVICES.identity, () =>
      respond(load('wrong-password-help-getStagUserListForActualUserV2.json')),
    );
    const config = fake.config();
    const err = (await fetchStudent(createStagApi(config, fake.fetch), config).catch(
      (e: unknown) => e,
    )) as StagError;
    expect(err).toBeInstanceOf(StagError);
    expect(err.message).toBe(
      'help/getStagUserListForActualUserV2: authentication failed: IS/STAG refused the username and password (IS/STAG: Unauthorized - K volání této služby je potřeba se přihlásit) (401)',
    );
    expect(err.status).toBe(401);
    expect(err.transient).toBe(false);
    expectNoCredential(err);
  });

  it('an expired ticket says to log in again', async () => {
    const err = await failure(() => respond(load('anonymous-terminy-getTerminyProStudenta.json')), {
      username: undefined,
      password: undefined,
      ticket: TICKET,
    });
    expect(err.message).toMatch(
      /authentication failed: the ticket is invalid or expired; log in again/,
    );
    expect(err.transient).toBe(false);
    expectNoCredential(err);
  });

  it('an invalid ticket at start fails with IS/STAG’s real answer, final, no credential', async () => {
    const fake = new FakeStag().on(SERVICES.identity, () =>
      respond(load('invalid-ticket-help-getStagUserListForActualUserV2.json')),
    );
    const config = fake.config({ username: undefined, password: undefined, ticket: TICKET });
    const err = (await fetchStudent(createStagApi(config, fake.fetch), config).catch(
      (e: unknown) => e,
    )) as StagError;
    expect(err).toBeInstanceOf(StagError);
    expect(err.message).toBe(
      'help/getStagUserListForActualUserV2: authentication failed: the ticket is invalid or expired; log in again and store a new one (IS/STAG: Unauthorized - invalid authorization data) (401)',
    );
    expect(err.transient).toBe(false);
    expectNoCredential(err);
  });

  it('redacts a credential the server echoes back', async () => {
    const err = await failure(
      () => new Response(`bad login student:${PASSWORD} (Basic ${BASIC})`, { status: 401 }),
    );
    expect(err.message).toContain('bad login student:<credential> (Basic <credential>)');
    expectNoCredential(err);
  });

  it('403 is final and keeps IS/STAG text on one line', async () => {
    const err = await failure(() => respond(load('anonymous-rozvrhy-getRozvrhByStudent.json')));
    expect(err.status).toBe(401);
    const denied = await failure(
      () => new Response('Pristup odepren.\n\nAccess denied.', { status: 403 }),
    );
    expect(denied.message).toBe(
      'terminy/getTerminyProStudenta: access denied: Pristup odepren. Access denied. (403)',
    );
    expect(denied.transient).toBe(false);
  });

  it('a missing parameter (IS/STAG answers 500) is final', async () => {
    const err = await failure(() =>
      respond(load('missing-parameter-predmety-getPredmetyByStudent.json')),
    );
    expect(err.message).toBe(
      'terminy/getTerminyProStudenta: Mandatory parametr was not specified: semestr (500)',
    );
    expect(err.transient).toBe(false);
  });

  it('429, 503, another 5xx, a refused connection and a timeout are transient', async () => {
    for (const status of [429, 503, 500, 502, 504]) {
      const err = await failure(() => new Response('busy', { status }));
      expect(err.transient, String(status)).toBe(true);
    }
    const refused = await failure(() =>
      Promise.reject(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error(`connect ECONNREFUSED ${PASSWORD}`), {
            code: 'ECONNREFUSED',
          }),
        }),
      ),
    );
    expect(refused.status).toBe(0);
    expect(refused.transient).toBe(true);
    expect(refused.message).toBe(
      'terminy/getTerminyProStudenta: connect ECONNREFUSED <credential>',
    );
    expectNoCredential(refused);
    const timeout = await failure(() =>
      Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    );
    expect(timeout.transient).toBe(true);
  });

  it('a 404 and a non-JSON page are final', async () => {
    expect((await failure(() => new Response('Not Found', { status: 404 }))).transient).toBe(false);
    const html = await failure(
      () => new Response('<html>Údržba</html>', { headers: { 'content-type': 'text/html' } }),
    );
    expect(html.message).toBe(
      'terminy/getTerminyProStudenta: expected JSON, got text/html: <html>Údržba</html> (200)',
    );
    expect(html.transient).toBe(false);
  });
});

/**
 * Responses captured with real credentials by scripts/capture-fixtures.mjs, when present.
 * They stay on the machine that captured them (git ignores `captured/`), so their values
 * are unknown here: these check only that every bean parses into the shape the ops
 * promise. The whole block is skipped until someone has captured; a check whose file a
 * login method does not record (a browser or ticket login records no wrong password) is
 * skipped on its own.
 */
const CAPTURED = new URL('captured/', FIXTURES);
const captured = (name: string): Envelope | undefined =>
  existsSync(new URL(name, CAPTURED)) ? load(name, CAPTURED) : undefined;
const anyCaptured = readdirSync(CAPTURED).some((f) => f.endsWith('.json'));
const has = (name: string): boolean => captured(name) !== undefined;
const WRONG_PASSWORD = 'wrong-password-help-getStagUserListForActualUserV2.json';
const INVALID_TICKET = 'invalid-ticket-help-getStagUserListForActualUserV2.json';
const RANGE = 'rozvrhy-getRozvrhByStudent-range.json';

describe.skipIf(!anyCaptured)('captured responses (scripts/capture-fixtures.mjs)', () => {
  it('the identity has a student role', () => {
    const env = captured('help-getStagUserListForActualUserV2.json');
    expect(env?.status).toBe(200);
    expect(pickStudent(env?.body).os_cislo).not.toBe('');
  });

  it('every exam term parses with an id, a subject, a date and a key', () => {
    const env = captured('terminy-getTerminyProStudenta.json');
    expect(env?.status).toBe(200);
    for (const t of examTerms(env?.body, '2026-12-19T12:00')) {
      expect(t.key, JSON.stringify(t)).toMatch(/^[^@]+@[0-9a-f]{12}$/);
      expect(t.subject, JSON.stringify(t)).toMatch(/^[^/]+\/[^/]+$/);
      expect(t.date, JSON.stringify(t)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      for (const v of [t.registration_opens, t.registration_closes, t.unregistration_closes]) {
        expect(v === null || /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/.test(v), JSON.stringify(t)).toBe(
          true,
        );
      }
    }
  });

  it('subjects, the timetable and the period parse', () => {
    for (const s of subjects(captured('predmety-getPredmetyByStudent.json')?.body)) {
      expect(s.subject).toMatch(/^[^/]+\/[^/]+$/);
    }
    for (const a of schedule(captured('rozvrhy-getRozvrhByStudent.json')?.body)) {
      expect(a.date !== null || a.weekday !== null, JSON.stringify(a)).toBe(true);
      expect(a.time_from === null || /^\d{2}:\d{2}$/.test(a.time_from)).toBe(true);
    }
    expect(period(captured('kalendar-getAktualniObdobiInfo.json')?.body)).not.toBeNull();
  });

  it.skipIf(!has(RANGE))('a timetable by date range dates every action inside the range', () => {
    const env = captured(RANGE);
    const query = (env as { query?: Record<string, string> } | undefined)?.query ?? {};
    const from = dateOnly(query.datumOd);
    const to = dateOnly(query.datumDo);
    expect(env?.status).toBe(200);
    for (const a of schedule(env?.body)) {
      const inside =
        a.date !== null && from !== null && to !== null && a.date >= from && a.date <= to;
      expect(inside, JSON.stringify(a)).toBe(true);
    }
  });

  it('grades and semester works parse with keys', () => {
    for (const g of grades(captured('znamky-getZnamkyByStudent.json')?.body)) {
      expect(g.key, JSON.stringify(g)).toMatch(/^[^/]+\/[^/]+\/[^@]*@[0-9a-f]{12}$/);
    }
    for (const f of ['podporaVyuky-getStavSP.json', 'podporaVyuky-getStavSP-mine.json']) {
      for (const w of semesterWorks(captured(f)?.body)) {
        expect(w.key, JSON.stringify(w)).toMatch(/^[^@]+@[0-9a-f]{12}$/);
        expect(w.subject, JSON.stringify(w)).not.toBe('');
      }
    }
  });

  it('the subject info of enrolled subjects parses', () => {
    for (const f of readdirSync(CAPTURED).filter((n) =>
      n.startsWith('captured-predmety-getPredmetInfo-'),
    )) {
      const info = subjectInfo(load(f, CAPTURED).body);
      expect(info?.subject, f).toMatch(/^[^/]+\/[^/]+$/);
    }
  });

  it('no login is a 401 that asks for Basic auth', () => {
    const env = captured('anonymous-help-getStagUserListForActualUserV2.json');
    expect(env?.status).toBe(401);
    expect(env?.www_authenticate).toMatch(/^Basic /);
  });

  it.skipIf(!has(INVALID_TICKET))('an invalid ticket is a 401', () => {
    expect(captured(INVALID_TICKET)?.status).toBe(401);
  });

  it.skipIf(!has(WRONG_PASSWORD))(
    'a wrong password is a 401 (recorded by a password login only, not by --login or STAG_TICKET)',
    () => {
      expect(captured(WRONG_PASSWORD)?.status).toBe(401);
    },
  );
});
