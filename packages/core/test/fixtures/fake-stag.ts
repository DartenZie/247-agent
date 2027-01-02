/**
 * A fake stag connector: the seven read ops over IS/STAG beans given in the manifest's
 * `config`, shaped by the real connector's normalizer (connectors/stag/src/normalize.ts),
 * so a task written against it runs unchanged against IS/STAG. Never touches the network.
 *
 * - `user`: the `help/getStagUserListForActualUserV2` body (default: one student,
 *   A99B0001P at FAV); `os_cislo` picks a role as on the real connector.
 * - `terms`: the `termin` list of `terminy/getTerminyProStudenta`. A `terms` key in the
 *   connector's state, when set, replaces it, so a test can move a term while the daemon
 *   runs (`PUT /v1/state/<name>/terms`).
 * - `subjects`: the `predmetStudenta` list; `schedule`: the `rozvrhovaAkce` list.
 * - `grades`: the `student_na_predmetu` list of `znamky/getZnamkyByStudent`; `works`: the
 *   `skupiny` list of `podporaVyuky/getStavSP`. A `grades` or `works` state key replaces
 *   it, like `terms`. The year, semester and subject filters apply to grades as on IS/STAG.
 * - `subject_info`: `predmety/getPredmetInfo` beans by subject, `{"KIV/SU": {…}}`; an
 *   unknown subject fails as on the real connector.
 * - `period`: `{year, semester}` used when an op gets none (default 2026, ZS).
 * - `now`: an ISO instant that fixes the clock for the registration state.
 *
 * Every call is appended to the `calls` state key as `{op, args}`.
 */
import { z } from 'zod';

import {
  examTerms,
  grades,
  pickStudent,
  pragueNow,
  schedule,
  semesterWorks,
  subjectInfo,
  subjects,
  type Raw,
} from '../../../../connectors/stag/src/normalize.ts';
import {
  defineTool,
  runConnector,
  toJson,
  type JsonValue,
} from '../../../connector-sdk/src/index.ts';

/** As ZČU answers: the student role carries no `aktivni`, and its userName is the osCislo. */
const DEFAULT_USER = {
  jmeno: 'Jana',
  prijmeni: 'Testovací',
  email: 'jana.testovaci@example.invalid',
  stagUserInfo: [{ userName: 'A99B0001P', role: 'ST', fakulta: 'FAV', osCislo: 'A99B0001P' }],
};

await runConnector({
  tools: (rt) => {
    const config = rt.env.config as Record<string, unknown>;
    const list = (v: unknown): Raw[] => (Array.isArray(v) ? (v as Raw[]) : []);
    const osCislo = typeof config.os_cislo === 'string' ? config.os_cislo : undefined;
    const student = pickStudent(config.user ?? DEFAULT_USER, osCislo);
    const p = (config.period ?? {}) as { year?: string; semester?: string };
    const year = p.year ?? '2026';
    const semester = p.semester ?? 'ZS';
    const now = (): Date => (typeof config.now === 'string' ? new Date(config.now) : new Date());

    const record = async (op: string, args: unknown): Promise<void> => {
      const calls = ((await rt.core.getState('calls')) ?? []) as JsonValue[];
      calls.push(toJson({ op, args: args as JsonValue }));
      await rt.core.putState('calls', calls);
    };

    return [
      defineTool({
        name: 'whoami',
        handler: async () => {
          await record('whoami', {});
          return toJson(student);
        },
      }),
      defineTool({
        name: 'list_exam_terms',
        input: {
          subject: z.string().min(1).optional(),
          upcoming: z.boolean().optional(),
          registered: z.boolean().optional(),
        },
        handler: async (args) => {
          await record('list_exam_terms', args);
          const override = await rt.core.getState('terms');
          const at = pragueNow(now());
          const wanted = args.subject?.toUpperCase();
          const terms = examTerms({ termin: list(override ?? config.terms) }, at).filter(
            (t) =>
              (wanted === undefined ||
                t.subject.toUpperCase() === wanted ||
                t.subject_code?.toUpperCase() === wanted) &&
              (args.registered !== true || t.registered) &&
              (args.upcoming !== true || (t.date !== null && t.date >= at.slice(0, 10))),
          );
          rt.log(`list_exam_terms -> ${String(terms.length)}`);
          return toJson({ terms });
        },
      }),
      defineTool({
        name: 'list_subjects',
        input: {
          year: z.string().optional(),
          semester: z.enum(['ZS', 'LS', 'any']).optional(),
        },
        handler: async (args) => {
          await record('list_subjects', args);
          return toJson({
            year: args.year ?? year,
            semester: args.semester ?? semester,
            subjects: subjects({ predmetStudenta: list(config.subjects) }),
          });
        },
      }),
      defineTool({
        name: 'get_schedule',
        input: {
          year: z.string().optional(),
          semester: z.enum(['ZS', 'LS']).optional(),
          from: z.string().optional(),
          to: z.string().optional(),
          all_dates: z.boolean().optional(),
        },
        handler: async (args) => {
          await record('get_schedule', args);
          if ((args.from === undefined) !== (args.to === undefined)) {
            throw new Error('get_schedule: pass from and to together');
          }
          const ranged = args.from !== undefined;
          return toJson({
            year: ranged ? null : (args.year ?? year),
            semester: ranged ? null : (args.semester ?? semester),
            from: args.from ?? null,
            to: args.to ?? null,
            actions: schedule({ rozvrhovaAkce: list(config.schedule) }),
          });
        },
      }),
      defineTool({
        name: 'list_grades',
        input: {
          year: z.string().optional(),
          semester: z.enum(['ZS', 'LS']).optional(),
          subject: z.string().min(1).optional(),
        },
        handler: async (args) => {
          await record('list_grades', args);
          const rows = list((await rt.core.getState('grades')) ?? config.grades);
          const wanted = args.subject?.toUpperCase();
          return toJson({
            year: args.year ?? 'any',
            semester: args.semester ?? 'any',
            grades: grades({ student_na_predmetu: rows }).filter(
              (g) =>
                (args.year === undefined || g.year === args.year) &&
                (args.semester === undefined || g.semester === args.semester) &&
                (wanted === undefined ||
                  g.subject.toUpperCase() === wanted ||
                  g.code?.toUpperCase() === wanted),
            ),
          });
        },
      }),
      defineTool({
        name: 'list_semester_works',
        input: {
          year: z.string().optional(),
          semester: z.enum(['ZS', 'LS']).optional(),
          subject: z.string().min(1).optional(),
          only_mine: z.boolean().optional(),
        },
        handler: async (args) => {
          await record('list_semester_works', args);
          const groups = list((await rt.core.getState('works')) ?? config.works);
          const wanted = args.subject?.toUpperCase();
          return toJson({
            year: args.year ?? year,
            semester: args.semester ?? semester,
            periods: [{ year: args.year ?? year, semester: args.semester ?? semester }],
            works: semesterWorks({ skupiny: groups }).filter(
              (w) =>
                wanted === undefined ||
                w.subject.toUpperCase() === wanted ||
                w.subject.toUpperCase().endsWith(`/${wanted}`),
            ),
          });
        },
      }),
      defineTool({
        name: 'get_subject_info',
        input: {
          subject: z.string().min(1),
          year: z.string().optional(),
          max_chars: z.number().int().optional(),
        },
        handler: async (args) => {
          await record('get_subject_info', args);
          const wanted = args.subject.trim().toUpperCase();
          const beans = (config.subject_info ?? {}) as Record<string, Raw>;
          const info = subjectInfo(beans[wanted] ?? null, args.max_chars ?? 4000);
          if (info === null) {
            throw new Error(
              `predmety/getPredmetInfo: no subject ${wanted} in IS/STAG for the academic year ${args.year ?? year} (404)`,
            );
          }
          return toJson(info);
        },
      }),
    ];
  },
});
