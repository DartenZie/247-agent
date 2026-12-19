/**
 * The stag examples end to end on a real daemon: the fake stag connector serving the
 * connector's synthesized IS/STAG fixtures through the real normalizer, the three example
 * pollers (docs/examples/connectors.d/stag-{exam-terms,grades,semester-works}.yaml, every
 * second) and the example tasks (connectors/stag/examples/*-to-chat.yaml) on the fake chat
 * connector. A moved term and a new term reach the chat once each; a change in occupancy
 * alone does not. A granted credit and a moved hand-in deadline reach it once each; a new
 * subject without results, another teacher's name and another submission do not.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import type { JsonValue } from './store/types.js';
import { createLogger } from './log.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const read = (rel: string): string =>
  readFileSync(new URL(`../../../${rel}`, import.meta.url), 'utf8');

type Bean = Record<string, unknown>;
/** An example poller, polling every second. */
const poller = (file: string): Bean => {
  const m = parse(read(`docs/examples/connectors.d/${file}`)) as { config: Bean };
  return { ...m, config: { ...m.config, schedule: '* * * * * *' } };
};
const TASKS = stringify({
  tasks: [
    ...['exam-terms', 'grades', 'semester-works'].flatMap(
      (f) => (parse(read(`connectors/stag/examples/${f}-to-chat.yaml`)) as { tasks: Bean[] }).tasks,
    ),
    {
      name: 'subject_info',
      trigger: { kind: 'manual' },
      action: {
        kind: 'connector',
        connector: 'stag',
        op: 'get_subject_info',
        args: { subject: '${event.payload.subject}', max_chars: 300 },
      },
    },
  ],
});
const body = (name: string): Bean =>
  (JSON.parse(read(`connectors/stag/test/fixtures/${name}`)) as { body: Bean }).body;
const TERMS = body('terminy-getTerminyProStudenta.json').termin as [Bean, ...Bean[]];
const GRADES = body('znamky-getZnamkyByStudent.json').student_na_predmetu as Bean[];
const WORKS = body('podporaVyuky-getStavSP.json').skupiny as Bean[];

const AGENT = {
  db: 'state.db',
  socket: 'core.sock',
  tasks: 'tasks.yaml',
  log: { level: 'debug' },
  connectors: [
    {
      name: 'stag',
      exec: ['node', `${FIXTURES}fake-stag.ts`],
      ops: [
        'whoami',
        'list_exam_terms',
        'list_subjects',
        'get_schedule',
        'list_grades',
        'list_semester_works',
        'get_subject_info',
      ],
      config: {
        terms: TERMS,
        grades: GRADES,
        works: WORKS,
        subject_info: { 'KIV/SU': body('predmety-getPredmetInfo-KIV-SU.json') },
        now: '2026-12-19T11:00:00Z',
      },
    },
    { name: 'chat', exec: ['node', `${FIXTURES}fake-chat.ts`], ops: ['send'] },
    poller('stag-exam-terms.yaml'),
    poller('stag-grades.yaml'),
    poller('stag-semester-works.yaml'),
  ],
};

let dir: string;
let daemon: Daemon;
let api: ApiClient;
let lines: Record<string, unknown>[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-stag-'));
  writeFileSync(join(dir, 'agent.yaml'), stringify(AGENT));
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  lines = [];
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function until(pred: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

const polls = (op = 'list_exam_terms'): Record<string, unknown>[] =>
  lines.filter((l) => l.msg === 'poller.polled' && l.op === op);

interface Sent {
  op: string;
  args: { text: string; ref: string };
}
const sent = async (): Promise<Sent['args'][]> =>
  (((await api.getState('chat', 'calls'))?.value ?? []) as unknown as Sent[])
    .filter((c) => c.op === 'send')
    .map((c) => c.args);

describe('stag exam terms to chat', () => {
  it('sends a moved and a new term once each, and ignores occupancy', async () => {
    // The first poll only seeds: the five terms of the fixture are not news.
    await until(async () => (await api.getState('stag_exam_terms', 'seen')) !== undefined);
    const seeded = (await api.getState('stag_exam_terms', 'seen'))?.value as string[];
    expect(seeded).toHaveLength(5);

    const moved = TERMS.map((t) =>
      t.termIdno === 9000101
        ? { ...t, mistnost: 'UN305', obsazeni: '13' }
        : t.termIdno === 9000103
          ? { ...t, obsazeni: '29' }
          : t,
    );
    const added = {
      ...TERMS[0],
      termIdno: 9000106,
      datum: { value: '28.1.2027' },
      poznamka: null,
    };
    await api.putState('stag', 'terms', [...moved, added] as unknown as JsonValue);

    await until(
      async () =>
        (await api.listRuns({ task: 'notify_exam_term', status: 'succeeded' })).length === 2,
    );
    // Two more polls after the change: nothing else is news.
    const after = polls().length;
    await until(() => polls().length >= after + 2);
    await daemon.core.executor.idle();

    const events = await api.listEvents({ type: 'stag.exam_term_changed' });
    expect(events.map((e) => (e.payload as { id: number }).id).sort()).toEqual([9000101, 9000106]);
    for (const e of events) {
      expect(e.source).toBe('stag_exam_terms');
      expect(e.dedup_key).toBe(`stag_exam_terms:${(e.payload as { key: string }).key}`);
    }
    expect(await api.listRuns({ task: 'notify_exam_term' })).toHaveLength(2);

    const texts = await sent();
    expect(texts).toHaveLength(2);
    const room = texts.find((t) => t.text.includes('UN UN305'));
    expect(room?.text).toBe(
      [
        'KIV/UPS Zkouška',
        'When: 2027-01-14T09:00, UN UN305',
        'Places: 13/20',
        'Registration: open, opens 2026-12-01T08:00, closes 2027-01-12T23:59',
        'Registered: no',
        '',
      ].join('\n'),
    );
    expect(room?.ref).toMatch(/^stag:9000101@[0-9a-f]{12}$/);
    expect(texts.find((t) => t.text.includes('2027-01-28'))).toBeDefined();
  }, 30_000);

  it('sends a granted credit and a moved deadline once each, and nothing else', async () => {
    await until(
      async () =>
        (await api.getState('stag_grades', 'seen')) !== undefined &&
        (await api.getState('stag_semester_works', 'seen')) !== undefined,
    );
    // Only subjects with a result are items: KIV/UPS, KMA/MA2 and KTV/TV1, not KIV/PIA.
    const seenGrades = (await api.getState('stag_grades', 'seen'))?.value as string[];
    expect(seenGrades.map((k) => k.split('@')[0]).sort()).toEqual([
      'KIV/UPS/2026/ZS',
      'KMA/MA2/2026/ZS',
      'KTV/TV1/2026/ZS',
    ]);
    expect((await api.getState('stag_semester_works', 'seen'))?.value).toHaveLength(3);

    const grades = GRADES.map((g) =>
      g.zkratka === 'PIA'
        ? { ...g, zppzk_hodnoceni: 'S', zppzk_datum: '19.12.2026', zppzk_pokus: '1' }
        : g.zkratka === 'MA2'
          ? { ...g, zk_ucit_jmeno: 'Someone Else' }
          : g,
    );
    const enrolled = { ...GRADES[1], zkratka: 'NEW', zk_typ_hodnoceni: 'S|N' };
    await api.putState('stag', 'grades', [...grades, enrolled] as unknown as JsonValue);

    const works = structuredClone(WORKS) as {
      bloky: { blok: Bean; mojeVybraneTema?: { temaShowExtendedInfo: Bean } }[];
    }[];
    for (const b of works.flatMap((g) => g.bloky)) {
      if (b.blok.blokIdno === 81002) {
        b.blok.tmOdevPovolitRadnyDo = { value: '15.1.2027 23:59' };
      }
      if (b.mojeVybraneTema !== undefined) {
        b.mojeVybraneTema.temaShowExtendedInfo.odevCelkovyPocet = 2;
      }
    }
    await api.putState('stag', 'works', works as unknown as JsonValue);

    await until(
      async () =>
        (await api.listRuns({ task: 'notify_grade', status: 'succeeded' })).length === 1 &&
        (await api.listRuns({ task: 'notify_semester_work', status: 'succeeded' })).length === 1,
    );
    const g = polls('list_grades').length;
    const w = polls('list_semester_works').length;
    await until(
      () => polls('list_grades').length >= g + 2 && polls('list_semester_works').length >= w + 2,
    );
    await daemon.core.executor.idle();

    const gradeEvents = await api.listEvents({ type: 'stag.grade_changed' });
    expect(gradeEvents).toHaveLength(1);
    expect(gradeEvents[0]?.source).toBe('stag_grades');
    expect(gradeEvents[0]?.payload).toMatchObject({
      subject: 'KIV/PIA',
      credit_result: 'S',
      credit_date: '2026-12-19',
    });
    const workEvents = await api.listEvents({ type: 'stag.semester_work_changed' });
    expect(workEvents).toHaveLength(1);
    expect(workEvents[0]?.payload).toMatchObject({
      id: '7001/81002/-',
      submit_until: '2027-01-15T23:59',
    });
    expect(await api.listRuns({ task: 'notify_grade' })).toHaveLength(1);
    expect(await api.listRuns({ task: 'notify_semester_work' })).toHaveLength(1);
    expect(await api.listRuns({ task: 'notify_exam_term' })).toHaveLength(0);

    const texts = await sent();
    expect(texts.map((t) => t.text).sort()).toEqual(
      [
        [
          'KIV/PIA (2026 ZS)',
          'Credit: granted, 2026-12-19',
          'Exam: -',
          'Subject: not completed yet',
          '',
        ].join('\n'),
        [
          'KIV/UPS: Protokol z měření',
          'State: Neodevzdáno',
          'Hand in by: 2027-01-15T23:59',
          'Points: -/10',
          '',
        ].join('\n'),
      ].sort(),
    );
    expect(texts.map((t) => t.ref).sort()).toEqual([
      expect.stringMatching(/^stag:7001\/81002\/-@[0-9a-f]{12}$/),
      expect.stringMatching(/^stag:KIV\/PIA\/2026\/ZS@[0-9a-f]{12}$/),
    ]);
  }, 30_000);

  it('answers get_subject_info from a manual task, and fails a subject it does not know', async () => {
    // The connector is up once the first poll has answered.
    await until(async () => (await api.getState('stag_exam_terms', 'seen')) !== undefined);
    const ok = await api.run('subject_info', { payload: { subject: 'kiv/su' } });
    const failed = await api.run('subject_info', { payload: { subject: 'KIV/XYZ' } });
    await until(async () => {
      const runs = await api.listRuns({ task: 'subject_info' });
      return (
        runs.length === 2 && runs.every((r) => r.status !== 'queued' && r.status !== 'running')
      );
    });
    const done = await api.getRun(ok.run.id);
    expect(done.status, JSON.stringify(done)).toBe('succeeded');
    expect(done.result).toMatchObject({
      subject: 'KIV/SU',
      exam_type: 'Zkouška',
      credit_before_exam: true,
      grading_scale: '1|2|3|4',
      truncated: true,
    });
    const bad = await api.getRun(failed.run.id);
    expect(bad.status).toBe('failed');
    expect(JSON.stringify(bad)).toContain('no subject KIV/XYZ');
  }, 30_000);
});
