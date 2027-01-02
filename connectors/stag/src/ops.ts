/**
 * The ops over the IS/STAG services, for the one student role picked at start. Every op
 * is a read: the services are called with the role's `stagUser` and `osCislo`, except
 * `get_subject_info`, whose public service gets only the subject and the year.
 */
import { StagError, type StagApi } from './api.js';
import type { StagConfig } from './config.js';
import {
  byDeadline,
  examPeriodOf,
  examTerms,
  grades,
  period,
  pickStudent,
  pragueNow,
  schedule,
  semesterWorks,
  subjectInfo,
  subjects,
  type ExamTerm,
  type Grade,
  type Period,
  type ScheduleAction,
  type SemesterWork,
  type Student,
  type SubjectInfo,
  type Subject,
} from './normalize.js';

export const SERVICES = {
  identity: 'help/getStagUserListForActualUserV2',
  period: 'kalendar/getAktualniObdobiInfo',
  terms: 'terminy/getTerminyProStudenta',
  subjects: 'predmety/getPredmetyByStudent',
  schedule: 'rozvrhy/getRozvrhByStudent',
  grades: 'znamky/getZnamkyByStudent',
  semesterWorks: 'podporaVyuky/getStavSP',
  subjectInfo: 'predmety/getPredmetInfo',
} as const;

export interface SubjectInfoArgs {
  /** `KIV/SU`, any case. */
  subject: string;
  year?: string | undefined;
  max_chars?: number | undefined;
}

/** How long the current academic year and semester are reused. */
const PERIOD_TTL_MS = 6 * 3600_000;

/** Calls the identity service and picks the student role; throws when it cannot. */
export async function fetchStudent(api: StagApi, config: StagConfig): Promise<Student> {
  const body = await api.get(SERVICES.identity);
  return pickStudent(body, config.os_cislo);
}

export interface TermFilter {
  subject?: string | undefined;
  upcoming?: boolean | undefined;
  registered?: boolean | undefined;
}

export interface PeriodArgs {
  year?: string | undefined;
  semester?: 'ZS' | 'LS' | 'any' | undefined;
}

export interface ScheduleArgs {
  year?: string | undefined;
  semester?: 'ZS' | 'LS' | undefined;
  from?: string | undefined;
  to?: string | undefined;
  all_dates?: boolean | undefined;
}

export interface GradeArgs {
  year?: string | undefined;
  semester?: 'ZS' | 'LS' | undefined;
  subject?: string | undefined;
}

export interface SemesterWorkArgs {
  year?: string | undefined;
  semester?: 'ZS' | 'LS' | undefined;
  subject?: string | undefined;
  only_mine?: boolean | undefined;
}

/** `KIV/UPS` → {pracZkr: KIV, zkrPredm: UPS}; `UPS` → {zkrPredm: UPS}. */
function subjectFilter(subject: string | undefined, dept: string, code: string) {
  if (subject === undefined) {
    return {};
  }
  const [a, b] = subject.trim().toUpperCase().split('/');
  return b === undefined ? { [code]: a } : { [dept]: a, [code]: b };
}

export class StagOps {
  private cachedPeriod: { value: Period; exams: Period | null; at: number } | undefined;

  constructor(
    private readonly api: StagApi,
    private readonly config: StagConfig,
    private readonly student: Student,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private get who(): { stagUser: string; osCislo: string } {
    return { stagUser: this.student.user_name, osCislo: this.student.os_cislo };
  }

  /** The student again, from a fresh identity call: also proves the credentials still work. */
  async whoami(): Promise<Student> {
    const body = await this.api.get(SERVICES.identity);
    return pickStudent(body, this.student.os_cislo);
  }

  async listExamTerms(filter: TermFilter = {}): Promise<{ terms: ExamTerm[] }> {
    const body = await this.api.get(SERVICES.terms, { ...this.who, lang: this.config.lang });
    const now = pragueNow(this.now());
    const wanted = filter.subject?.trim().toUpperCase();
    const terms = examTerms(body, now).filter(
      (t) =>
        (wanted === undefined ||
          t.subject.toUpperCase() === wanted ||
          t.subject_code?.toUpperCase() === wanted) &&
        (filter.registered !== true || t.registered) &&
        (filter.upcoming !== true || (t.date !== null && t.date >= now.slice(0, 10))),
    );
    return { terms };
  }

  async listSubjects(
    args: PeriodArgs = {},
  ): Promise<{ year: string; semester: string; subjects: Subject[] }> {
    const p = await this.resolvePeriod(args.year, args.semester === 'any' ? '%' : args.semester);
    const body = await this.api.get(SERVICES.subjects, {
      ...this.who,
      rok: p.year,
      semestr: p.semester,
      lang: this.config.lang,
    });
    return {
      year: p.year,
      semester: p.semester === '%' ? 'any' : p.semester,
      subjects: subjects(body),
    };
  }

  async getSchedule(args: ScheduleArgs = {}): Promise<{
    year: string | null;
    semester: string | null;
    from: string | null;
    to: string | null;
    actions: ScheduleAction[];
  }> {
    if ((args.from === undefined) !== (args.to === undefined)) {
      throw new Error('get_schedule: pass from and to together');
    }
    if (args.from !== undefined && args.to !== undefined) {
      // IS/STAG ignores rok, semestr and vsechnyCasyKonani with a date range.
      const body = await this.api.get(SERVICES.schedule, {
        ...this.who,
        datumOd: czDate(args.from),
        datumDo: czDate(args.to),
        lang: this.config.lang,
      });
      return { year: null, semester: null, from: args.from, to: args.to, actions: schedule(body) };
    }
    const p = await this.resolvePeriod(args.year, args.semester);
    const body = await this.api.get(SERVICES.schedule, {
      ...this.who,
      rok: p.year,
      semestr: p.semester,
      vsechnyCasyKonani: args.all_dates === true ? true : undefined,
      lang: this.config.lang,
    });
    return { year: p.year, semester: p.semester, from: null, to: null, actions: schedule(body) };
  }

  async listGrades(args: GradeArgs = {}): Promise<{
    year: string;
    semester: string;
    grades: Grade[];
  }> {
    // Without `rok` IS/STAG returns every year, so a resit in September of last year's
    // summer semester still shows after the current period has moved on.
    const body = await this.api.get(SERVICES.grades, {
      ...this.who,
      rok: args.year,
      semestr: args.semester,
      ...subjectFilter(args.subject, 'pracZkr', 'zkrPredm'),
    });
    return { year: args.year ?? 'any', semester: args.semester ?? 'any', grades: grades(body) };
  }

  async listSemesterWorks(args: SemesterWorkArgs = {}): Promise<{
    year: string;
    semester: string;
    /** What was read: the current semester, and before it the one still in its exam period. */
    periods: Period[];
    works: SemesterWork[];
  }> {
    const p = await this.resolvePeriod(args.year, args.semester);
    const exams =
      args.year === undefined && args.semester === undefined
        ? (await this.currentPeriods()).exams
        : null;
    const periods = exams === null ? [p] : [exams, p];
    const works: SemesterWork[] = [];
    for (const { year, semester } of periods) {
      const body = await this.api.get(SERVICES.semesterWorks, {
        stagUser: this.student.user_name,
        rokVarianty: year,
        semestr: semester,
        jenKdeMamPraci: args.only_mine === true ? true : undefined,
        ...subjectFilter(args.subject, 'pracZkr', 'zkrPredm'),
        lang: this.config.lang,
      });
      works.push(...semesterWorks(body));
    }
    return { year: p.year, semester: p.semester, periods, works: works.sort(byDeadline) };
  }

  async getSubjectInfo(args: SubjectInfoArgs): Promise<SubjectInfo> {
    const [department, code, extra] = args.subject.trim().toUpperCase().split('/');
    if (
      department === undefined ||
      code === undefined ||
      extra !== undefined ||
      !department ||
      !code
    ) {
      throw new StagError(
        SERVICES.subjectInfo,
        0,
        `subject must be <department>/<code>, such as KIV/SU; got ${args.subject}`,
        { final: true },
      );
    }
    const year = args.year ?? (await this.currentPeriod()).year;
    // A public service: the subject and the year only, nothing about the student.
    const body = await this.api.get(SERVICES.subjectInfo, {
      katedra: department,
      zkratka: code,
      rok: year,
      lang: this.config.lang,
    });
    const info = subjectInfo(body, args.max_chars ?? 4000);
    if (info === null) {
      // IS/STAG answers an unknown subject with 204 and no body.
      throw new StagError(
        SERVICES.subjectInfo,
        404,
        `no subject ${department}/${code} in IS/STAG for the academic year ${year}`,
        { final: true },
      );
    }
    return info;
  }

  /** The given year and semester, the missing ones from IS/STAG's current period. */
  private async resolvePeriod(year?: string, semester?: string): Promise<Period> {
    if (year !== undefined && semester !== undefined) {
      return { year, semester };
    }
    const current = await this.currentPeriod();
    return { year: year ?? current.year, semester: semester ?? current.semester };
  }

  private async currentPeriod(): Promise<Period> {
    return (await this.currentPeriods()).value;
  }

  private async currentPeriods(): Promise<{ value: Period; exams: Period | null }> {
    const at = this.now().getTime();
    if (this.cachedPeriod !== undefined && at - this.cachedPeriod.at < PERIOD_TTL_MS) {
      return this.cachedPeriod;
    }
    const body = await this.api.get(SERVICES.period);
    const value = period(body);
    if (value === null) {
      throw new Error(
        `${SERVICES.period}: no current academic year and semester in the answer; pass year and semester`,
      );
    }
    const exams = examPeriodOf(body, pragueNow(this.now()).slice(0, 10));
    this.cachedPeriod = { value, exams, at };
    return this.cachedPeriod;
  }
}

/** "2027-01-14" → "14.1.2027", the form IS/STAG's date parameters take. */
export function czDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) {
    throw new Error(`not a date (YYYY-MM-DD): ${iso}`);
  }
  const [, y = '', mo = '', d = ''] = m;
  return `${String(Number(d))}.${String(Number(mo))}.${y}`;
}
