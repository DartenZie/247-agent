/**
 * IS/STAG beans → the flat items the ops return. Pure functions, no local imports: the
 * fake under packages/core/test/fixtures/fake-stag.ts runs this file from source, so the
 * fake and the connector return the same shapes.
 *
 * IS/STAG's JSON is loose in places, so every reader is defensive: a date may come as
 * "14.1.2027", "14.1.2027 9:30", an ISO string or wrapped as `{"value": "…"}`; numbers may
 * come as strings; flags as booleans or "A"/"N"; an instant may come as epoch milliseconds.
 * Dates and times leave here as ISO 8601 local time of the university (Europe/Prague),
 * without an offset.
 */
import { createHash } from 'node:crypto';

export type Raw = Record<string, unknown>;

/** The value of `v`, unwrapped from `{value}`, as a trimmed string; `null` when empty. */
export function text(v: unknown): string | null {
  let x = v;
  if (typeof x === 'object' && x !== null && 'value' in x) {
    x = x.value;
  }
  if (typeof x === 'number' || typeof x === 'boolean') {
    return String(x);
  }
  if (typeof x !== 'string') {
    return null;
  }
  const t = x.trim();
  return t === '' || t === 'null' ? null : t;
}

/** A whole number, or `null`. */
export function int(v: unknown): number | null {
  const t = text(v);
  if (t === null || !/^-?\d+$/.test(t)) {
    return null;
  }
  return Number(t);
}

/** `true`, "true", "A" (ano) → true; `false`, "false", "N" → false; anything else → null. */
export function flag(v: unknown): boolean | null {
  const t = text(v)?.toLowerCase();
  if (t === 'true' || t === 'a' || t === 'ano' || t === 'y' || t === 'yes') {
    return true;
  }
  if (t === 'false' || t === 'n' || t === 'ne' || t === 'no') {
    return false;
  }
  return null;
}

const pad = (n: string | number): string => String(n).padStart(2, '0');

/** "9:05", "09:05:00", {"value": "9:05"} → "09:05"; anything else → null. */
export function clock(v: unknown): string | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text(v) ?? '');
  if (m === null) {
    return null;
  }
  const [, h = '', min = ''] = m;
  return Number(h) < 24 && Number(min) < 60 ? `${pad(h)}:${min}` : null;
}

/**
 * A date or date-time: "14.1.2027", "14.1.2027 23:59[:ss]", "2027-01-14",
 * "2027-01-14T23:59[:ss][.sss]" → "2027-01-14" or "2027-01-14T23:59", taken as local time.
 * An instant (an ISO string with `Z` or an offset, or epoch milliseconds or seconds as a
 * number or a 10- or 13-digit string) becomes the Prague wall time. Anything else → null.
 */
export function dateTime(v: unknown): string | null {
  const t = text(v);
  if (t === null) {
    return null;
  }
  if (/^-?\d{13}$/.test(t) || /^-?\d{10}$/.test(t)) {
    const ms = Number(t) * (t.replace('-', '').length === 10 ? 1000 : 1);
    return pragueNow(new Date(ms));
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(t)) {
    const instant = new Date(t);
    return Number.isNaN(instant.getTime()) ? null : pragueNow(instant);
  }
  let y: string | undefined;
  let mo: string | undefined;
  let d: string | undefined;
  let rest: string | undefined;
  const cz = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})(?:\s+(.+))?$/.exec(t);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](.+))?$/.exec(t);
  if (cz !== null) {
    [, d, mo, y, rest] = cz;
  } else if (iso !== null) {
    [, y, mo, d, rest] = iso;
  } else {
    return null;
  }
  if (y === undefined || mo === undefined || d === undefined) {
    return null;
  }
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const date = `${y}-${pad(month)}-${pad(day)}`;
  if (rest === undefined) {
    return date;
  }
  const time = clock(/^(\d{1,2}:\d{2}(?::\d{2})?)/.exec(rest)?.[1]);
  return time === null ? date : `${date}T${time}`;
}

/** Only the date part of `dateTime`. */
export function dateOnly(v: unknown): string | null {
  return dateTime(v)?.slice(0, 10) ?? null;
}

/** A date plus a separate clock time → "2027-01-14T09:00", or the date alone. */
function at(date: string | null, time: string | null): string | null {
  if (date === null) {
    return null;
  }
  return time === null ? date : `${date}T${time}`;
}

/** "Ing. Jana Nováková, Ph.D." from a teacher bean, or a plain string; null when empty. */
export function person(v: unknown): string | null {
  if (typeof v === 'string') {
    return text(v);
  }
  if (typeof v !== 'object' || v === null) {
    return null;
  }
  const p = v as Raw;
  const name = [text(p.titulPred), text(p.jmeno), text(p.prijmeni)]
    .filter((s): s is string => s !== null)
    .join(' ');
  if (name === '') {
    return null;
  }
  const after = text(p.titulZa);
  return after === null ? name : `${name}, ${after}`;
}

/** The current wall-clock time in Europe/Prague as "YYYY-MM-DDTHH:MM". */
export function pragueNow(now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Prague',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

/** A list under `key`, or the body itself when it is the list; [] when absent. */
export function listOf(body: unknown, key: string): Raw[] {
  const list = Array.isArray(body)
    ? body
    : typeof body === 'object' && body !== null
      ? (body as Raw)[key]
      : undefined;
  if (Array.isArray(list)) {
    return list.filter((x): x is Raw => typeof x === 'object' && x !== null);
  }
  // A single bean where a list was expected.
  return typeof list === 'object' && list !== null ? [list as Raw] : [];
}

// --- identity ------------------------------------------------------------------------

export interface Student {
  os_cislo: string;
  /** The IS/STAG user name of the student role, sent as `stagUser` on every call. */
  user_name: string;
  name: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  faculty: string | null;
}

/**
 * The student role from `help/getStagUserListForActualUserV2`: the one with `osCislo`
 * when given, else the only active one. Throws a message that names the choices when it
 * cannot pick (the account's own personal numbers, no credentials).
 */
export function pickStudent(body: unknown, osCislo?: string): Student {
  const top = (typeof body === 'object' && body !== null ? body : {}) as Raw;
  const roles = listOf(top, 'stagUserInfo');
  const students = roles.filter(
    (r) => text(r.role)?.toUpperCase() === 'ST' && text(r.osCislo) !== null,
  );
  if (students.length === 0) {
    const have = roles.map((r) => text(r.role)).filter((r): r is string => r !== null);
    throw new Error(
      `the account has no student role in IS/STAG${have.length > 0 ? ` (its roles: ${have.join(', ')})` : ''}`,
    );
  }
  const numbers = students.map((r) => text(r.osCislo) ?? '');
  let role: Raw | undefined;
  if (osCislo !== undefined) {
    role = students.find((r) => text(r.osCislo)?.toUpperCase() === osCislo.toUpperCase());
    if (role === undefined) {
      throw new Error(
        `os_cislo ${osCislo} is not a student role of this account (its student roles: ${numbers.join(', ')})`,
      );
    }
  } else {
    const active = students.filter((r) => flag(r.aktivni) !== false);
    if (active.length !== 1) {
      throw new Error(
        `the account has ${String(active.length || students.length)} student roles (${numbers.join(', ')}); set os_cislo to pick one`,
      );
    }
    role = active[0];
  }
  const r = role ?? {};
  const first = text(top.jmeno);
  const last = text(top.prijmeni);
  return {
    os_cislo: text(r.osCislo) ?? '',
    user_name: text(r.userName) ?? text(r.osCislo) ?? '',
    name: person({ titulPred: top.titulPred, jmeno: first, prijmeni: last, titulZa: top.titulZa }),
    first_name: first,
    last_name: last,
    email: text(r.email) ?? text(top.email),
    faculty: text(r.fakulta),
  };
}

// --- exam terms ----------------------------------------------------------------------

export type RegistrationState = 'not_open_yet' | 'open' | 'closed' | 'cancelled';

export interface ExamTerm {
  /** `<id>@<hash>`; the hash covers date, times, room, registration window, cancellation. */
  key: string;
  id: number | string;
  subject: string;
  department: string | null;
  subject_code: string | null;
  year: string | null;
  semester: string | null;
  kind: string | null;
  retake: boolean;
  date: string | null;
  time_from: string | null;
  time_to: string | null;
  start: string | null;
  end: string | null;
  building: string | null;
  room: string | null;
  location: string | null;
  capacity: number | null;
  occupied: number | null;
  registration_opens: string | null;
  registration_closes: string | null;
  unregistration_closes: string | null;
  registration: RegistrationState;
  registered: boolean;
  can_change: boolean | null;
  reason: string | null;
  in_queue: boolean;
  cancelled: boolean;
  teacher: string | null;
  note: string | null;
}

/** The fields a student acts on; occupancy and the student's own flags stay out. */
export function termKey(t: Omit<ExamTerm, 'key'>): string {
  const hash = createHash('sha256')
    .update(
      JSON.stringify([
        t.date,
        t.time_from,
        t.time_to,
        t.building,
        t.room,
        t.registration_opens,
        t.registration_closes,
        t.unregistration_closes,
        t.cancelled,
      ]),
    )
    .digest('hex')
    .slice(0, 12);
  return `${String(t.id)}@${hash}`;
}

/** Where the registration window stands at `now` ("YYYY-MM-DDTHH:MM", Prague time). */
function registrationState(
  t: Pick<ExamTerm, 'cancelled' | 'registration_opens' | 'registration_closes' | 'start'>,
  now: string,
): RegistrationState {
  if (t.cancelled) {
    return 'cancelled';
  }
  // A date without a time compares as the start of that day.
  if (t.registration_opens !== null && now < t.registration_opens) {
    return 'not_open_yet';
  }
  const closes = t.registration_closes ?? t.start;
  if (closes !== null && now > (closes.length === 10 ? `${closes}T23:59` : closes)) {
    return 'closed';
  }
  return 'open';
}

/** One `terminProStudenta` bean → an item; null when it has no id. */
export function examTerm(raw: Raw, now: string): ExamTerm | null {
  const idText = text(raw.termIdno);
  if (idText === null) {
    return null;
  }
  const id = /^\d+$/.test(idText) ? Number(idText) : idText;
  const department = text(raw.katedra);
  const code = text(raw.predmet);
  const when = dateTime(raw.datum);
  const date = when?.slice(0, 10) ?? null;
  // casOd may be missing while datum carries the time.
  const timeFrom = clock(raw.casOd) ?? (when !== null && when.length > 10 ? when.slice(11) : null);
  const timeTo = clock(raw.casDo);
  const building = text(raw.budova);
  const room = text(raw.mistnost);
  const platnost = text(raw.platnost);
  const base = {
    id,
    subject: [department, code].filter((s): s is string => s !== null).join('/'),
    department,
    subject_code: code,
    year: text(raw.rok),
    semester: text(raw.semestr),
    kind: text(raw.typTerminu),
    retake: flag(raw.opravny) === true,
    date,
    time_from: timeFrom,
    time_to: timeTo,
    start: at(date, timeFrom),
    end: timeTo === null ? null : at(date, timeTo),
    building,
    room,
    location: [building, room].filter((s): s is string => s !== null).join(' ') || null,
    capacity: int(raw.limit),
    occupied: int(raw.obsazeni),
    registration_opens: dateTime(raw.zacatekPrihlasovani),
    registration_closes: dateTime(raw.deadlineDatumPrihlaseni),
    unregistration_closes: dateTime(raw.deadlineDatumOdhlaseni),
    registered: flag(raw.zapsan) === true,
    can_change: flag(raw.lzeZapsatOdepsat),
    reason:
      text(raw.textDuvoduProcNelzeZapsatOdepsat) ?? text(raw.popisDuvoduProcNelzeZapsatOdepsat),
    in_queue: flag(raw.frontaZapsan) === true,
    // IS/STAG marks a valid record "A"; the service returns cancelled terms only when the
    // student is registered on them.
    cancelled: platnost !== null && platnost.toUpperCase() !== 'A',
    teacher: person(raw.ucitel),
    note: text(raw.poznamka),
  };
  const withState = { ...base, registration: registrationState(base, now) };
  return { key: termKey(withState), ...withState };
}

/** The `termin` list of `terminy/getTerminyProStudenta`, sorted by start, then id. */
export function examTerms(body: unknown, now: string): ExamTerm[] {
  return listOf(body, 'termin')
    .map((r) => examTerm(r, now))
    .filter((t): t is ExamTerm => t !== null)
    .sort(
      (a, b) =>
        (a.start ?? '').localeCompare(b.start ?? '') || String(a.id).localeCompare(String(b.id)),
    );
}

// --- subjects ------------------------------------------------------------------------

export interface Subject {
  subject: string;
  department: string | null;
  code: string | null;
  name: string | null;
  year: string | null;
  credits: number | null;
  status: string | null;
  exam_type: string | null;
  completion: string | null;
  recognized: boolean;
}

/** The `predmetStudenta` list of `predmety/getPredmetyByStudent`. */
export function subjects(body: unknown): Subject[] {
  return listOf(body, 'predmetStudenta').map((r) => {
    const department = text(r.katedra);
    const code = text(r.zkratka);
    return {
      subject: [department, code].filter((s): s is string => s !== null).join('/'),
      department,
      code,
      name: text(r.nazev),
      year: text(r.rok),
      credits: int(r.kredity),
      status: text(r.statut),
      exam_type: text(r.typZk),
      completion: text(r.stavAbsolvovani),
      recognized: flag(r.uznano) === true,
    };
  });
}

// --- timetable -----------------------------------------------------------------------

export interface ScheduleAction {
  id: number | string | null;
  subject: string;
  name: string | null;
  kind: string | null;
  kind_short: string | null;
  day: string | null;
  weekday: number | null;
  time_from: string | null;
  time_to: string | null;
  week: string | null;
  week_from: number | null;
  week_to: number | null;
  date: string | null;
  date_from: string | null;
  date_to: string | null;
  building: string | null;
  room: string | null;
  location: string | null;
  teachers: string | null;
  semester: string | null;
  /** The action does not take place: as a whole, or on its own date. */
  cancelled: boolean;
  /** The dates on which IS/STAG says the action does not take place ("Nekoná se"). */
  not_held_on: string[];
  note: string | null;
}

/** "Nekoná se", "nekoná se", "Zrušeno": the action does not take place. */
const saysNotHeld = (s: string): boolean =>
  flag(s) === true ||
  /^(nekona|zrus|odpada)/.test(
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase(),
  );

/** One "d.m.yyyy: note" entry of `nekonaSe`, up to the next entry. */
const DATED_NOTE =
  /(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})\s*:\s*(.*?)\s*(?=[,;]?\s*\d{1,2}\.\s*\d{1,2}\.\s*\d{4}\s*:|$)/gs;

/**
 * `nekonaSe` of a timetable action. ZČU sends dated notes, "3.11.2026: Koná se" (it takes
 * place) or "… Nekoná se" (it does not); a bare flag or note marks the whole action.
 */
function notHeld(v: unknown, date: string | null): { cancelled: boolean; dates: string[] } {
  const t = text(v);
  if (t === null) {
    return { cancelled: false, dates: [] };
  }
  const entries = [...t.matchAll(DATED_NOTE)];
  if (entries.length === 0) {
    return { cancelled: saysNotHeld(t), dates: [] };
  }
  const dates = entries
    .filter(([, , note]) => saysNotHeld(note ?? ''))
    .map(([, d]) => dateOnly(d))
    .filter((d): d is string => d !== null);
  const unique = [...new Set(dates)].sort();
  return { cancelled: date !== null && unique.includes(date), dates: unique };
}

const WEEKDAYS: Record<string, number> = {
  po: 1,
  pondeli: 1,
  mon: 1,
  ut: 2,
  utery: 2,
  tue: 2,
  st: 3,
  streda: 3,
  wed: 3,
  ct: 4,
  ctvrtek: 4,
  thu: 4,
  pa: 5,
  patek: 5,
  fri: 5,
  so: 6,
  sobota: 6,
  sat: 6,
  ne: 7,
  nedele: 7,
  sun: 7,
};

/** "Út", "Úterý", "Tue", "Tuesday" → 2 (Monday is 1). */
export function weekday(...names: unknown[]): number | null {
  for (const n of names) {
    const t = text(n)
      ?.normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    if (t === undefined) {
      continue;
    }
    const hit = WEEKDAYS[t] ?? WEEKDAYS[t.slice(0, 3)] ?? WEEKDAYS[t.slice(0, 2)];
    if (hit !== undefined) {
      return hit;
    }
  }
  return null;
}

/** The `rozvrhovaAkce` list of `rozvrhy/getRozvrhByStudent`, sorted by date or weekday and time. */
export function schedule(body: unknown): ScheduleAction[] {
  return listOf(body, 'rozvrhovaAkce')
    .map((r): ScheduleAction => {
      const department = text(r.katedra);
      const code = text(r.predmet);
      const building = text(r.budova);
      const room = text(r.mistnost);
      const idText = text(r.roakIdno);
      const date = dateOnly(r.datum);
      const off = notHeld(r.nekonaSe, date);
      return {
        id: idText === null ? null : /^\d+$/.test(idText) ? Number(idText) : idText,
        subject: [department, code].filter((s): s is string => s !== null).join('/'),
        name: text(r.nazev),
        kind: text(r.typAkce),
        kind_short: text(r.typAkceZkr),
        day: text(r.den),
        weekday: weekday(r.denZkr, r.den),
        time_from: clock(r.hodinaSkutOd),
        time_to: clock(r.hodinaSkutDo),
        week: text(r.tyden),
        week_from: int(r.tydenOd),
        week_to: int(r.tydenDo),
        date,
        date_from: dateOnly(r.datumOd),
        date_to: dateOnly(r.datumDo),
        building,
        room,
        location: [building, room].filter((s): s is string => s !== null).join(' ') || null,
        teachers: text(r.vsichniUciteleJmenaTituly) ?? person(r.ucitel),
        semester: text(r.semestr),
        cancelled: off.cancelled,
        not_held_on: off.dates,
        note: text(r.poznamkaRozvrhare),
      };
    })
    .sort(
      (a, b) =>
        (a.date ?? '').localeCompare(b.date ?? '') ||
        (a.weekday ?? 8) - (b.weekday ?? 8) ||
        (a.time_from ?? '').localeCompare(b.time_from ?? ''),
    );
}

// --- the current period --------------------------------------------------------------

export interface Period {
  year: string;
  semester: string;
}

/** `kalendar/getAktualniObdobiInfo` → the academic year and semester to use by default. */
export function period(body: unknown): Period | null {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Raw;
  const year = text(b.akademRokInteligentne) ?? text(b.akademRok);
  const semester = text(b.semestrInteligentne) ?? text(b.semestr) ?? text(b.obdobi);
  if (year === null || semester === null || !/^(ZS|LS)$/i.test(semester)) {
    return null;
  }
  return { year, semester: semester.toUpperCase() };
}

/**
 * The semester whose exam period still runs on `today` (YYYY-MM-DD) although IS/STAG's
 * current period has moved past it, or null. IS/STAG switches the day after the last
 * teaching day, while hand-ins and credits go on until the exam period ends.
 */
export function examPeriodOf(body: unknown, today: string): Period | null {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Raw;
  const now = period(body);
  const year = text(b.akademRok);
  if (now === null || year === null) {
    return null;
  }
  if (now.semester === 'LS') {
    const end = dateOnly(b.posledniDenZimnihoZkouskoveho);
    return end !== null && today <= end ? { year: now.year, semester: 'ZS' } : null;
  }
  // After the summer teaching the current period may already name the next academic year.
  return Number(now.year) > Number(year) ? { year, semester: 'LS' } : null;
}

// --- grades and credits --------------------------------------------------------------

/** A number such as 7, "7.5" or "7,5" (Czech decimal comma), or null. */
export function decimal(v: unknown): number | null {
  const t = text(v)?.replace(',', '.');
  if (t === undefined || !/^-?\d+(\.\d+)?$/.test(t)) {
    return null;
  }
  return Number(t);
}

const shortHash = (fields: unknown[]): string =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex').slice(0, 12);

export interface Grade {
  /** `<subject>/<year>/<semester>@<hash>`; the hash covers the credit and exam results, dates, attempts and points. */
  key: string;
  subject: string;
  department: string | null;
  code: string | null;
  year: string | null;
  semester: string | null;
  credit_type: string | null;
  credit_result: string | null;
  credit_date: string | null;
  credit_attempt: number | null;
  credit_teacher: string | null;
  credit_recognized: boolean;
  exam_type: string | null;
  exam_result: string | null;
  exam_date: string | null;
  exam_attempt: number | null;
  exam_points: number | null;
  exam_teacher: string | null;
  completion: string | null;
  recognized: boolean;
}

/** The fields a student acts on: who entered a result stays out. */
export function gradeKey(g: Omit<Grade, 'key'>): string {
  const id = [g.subject, g.year ?? '', g.semester ?? ''].join('/');
  return `${id}@${shortHash([
    g.credit_result,
    g.credit_date,
    g.credit_attempt,
    g.exam_result,
    g.exam_date,
    g.exam_attempt,
    g.exam_points,
  ])}`;
}

/**
 * The `student_na_predmetu` list of `znamky/getZnamkyByStudent`: one row per subject, with
 * the credit (`zppzk_*`, zápočet) and the exam (`zk_*`) side by side.
 */
export function grades(body: unknown): Grade[] {
  return listOf(body, 'student_na_predmetu')
    .map((r): Grade => {
      const department = text(r.katedra);
      const code = text(r.zkratka);
      const g = {
        subject: [department, code].filter((s): s is string => s !== null).join('/'),
        department,
        code,
        year: text(r.rok),
        semester: text(r.semestr),
        credit_type: text(r.zppzk_typ_hodnoceni),
        credit_result: text(r.zppzk_hodnoceni),
        credit_date: dateTime(r.zppzk_datum),
        credit_attempt: int(r.zppzk_pokus),
        credit_teacher: text(r.zppzk_ucit_jmeno),
        credit_recognized: flag(r.zppzk_uznan) === true,
        exam_type: text(r.zk_typ_hodnoceni),
        exam_result: text(r.zk_hodnoceni),
        exam_date: dateTime(r.zk_datum),
        exam_attempt: int(r.zk_pokus),
        exam_points: decimal(r.zk_body),
        exam_teacher: text(r.zk_ucit_jmeno),
        completion: text(r.stavAbsolvovani),
        recognized: flag(r.predmetUznany) === true,
      };
      return { key: gradeKey(g), ...g };
    })
    .sort(
      (a, b) =>
        (a.year ?? '').localeCompare(b.year ?? '') ||
        (a.semester ?? '').localeCompare(b.semester ?? '') ||
        a.subject.localeCompare(b.subject),
    );
}

// --- semester works ------------------------------------------------------------------

export interface SemesterWork {
  /** `<group>/<block>/<topic or ->@<hash>`; the hash covers names, windows, deadlines, state and result. */
  key: string;
  id: string;
  subject: string;
  group: string | null;
  block: string | null;
  block_type: string | null;
  mandatory: boolean | null;
  topic: string | null;
  topic_id: number | string | null;
  registration_opens: string | null;
  registration_closes: string | null;
  registered: boolean | null;
  submit_from: string | null;
  submit_until: string | null;
  submit_late_until: string | null;
  submit_resit_until: string | null;
  can_submit: boolean | null;
  submissions: number | null;
  state: string | null;
  state_text: string | null;
  points: number | null;
  max_points: number | null;
  result: string | null;
  evaluated_at: string | null;
  teacher: string | null;
  /** The minimum points of the block or topic, and how many hand-ins it allows. */
  min_points: number | null;
  max_submissions: number | null;
  /** The group as a whole (often the whole subject): points so far, maximum, minimum, met. */
  group_points: number | null;
  group_max_points: number | null;
  group_min_points: number | null;
  group_passed: boolean | null;
}

const obj = (v: unknown): Raw =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {};

/** The first readable value of `read` over `candidates`. */
function first<T>(read: (v: unknown) => T | null, ...candidates: unknown[]): T | null {
  for (const c of candidates) {
    const v = read(c);
    if (v !== null) {
      return v;
    }
  }
  return null;
}

const idOf = (v: unknown): number | string | null => {
  const t = text(v);
  return t === null ? null : /^\d+$/.test(t) ? Number(t) : t;
};

/** The student's topic in a block: the chosen one, the only one, or one they are registered for. */
function myTopic(showBlok: Raw): Raw | null {
  for (const k of ['mojeVybraneTema', 'zobrazitJedineTema', 'mojeNavrhnuteTema']) {
    const t = obj(showBlok[k]);
    if (Object.keys(t).length > 0) {
      return t;
    }
  }
  const registered = listOf(showBlok, 'temata').find(
    (t) => flag(obj(t.prihlaseniStudentaInfo).prihlasen) === true,
  );
  return registered ?? null;
}

export function semesterWorkKey(w: Omit<SemesterWork, 'key'>): string {
  return `${w.id}@${shortHash([
    w.block,
    w.topic,
    w.registration_opens,
    w.registration_closes,
    w.submit_from,
    w.submit_until,
    w.submit_late_until,
    w.submit_resit_until,
    w.state,
    w.points,
    w.result,
  ])}`;
}

/**
 * `podporaVyuky/getStavSP` (groups → blocks → topics) → one item per block of a group, with
 * the student's own topic when they have one. Topic deadlines win over the block's.
 */
export function semesterWorks(body: unknown): SemesterWork[] {
  const items: SemesterWork[] = [];
  for (const showGroup of listOf(body, 'skupiny')) {
    const group = obj(showGroup.skupinaStudentu);
    const groupId = text(group.skupIdno) ?? text(showGroup.skupIdno) ?? '-';
    const department = text(group.pracZkr);
    const code = text(group.zkrPredm);
    const subject =
      [department, code].filter((s): s is string => s !== null).join('/') ||
      (text(group.predmet) ?? '');
    for (const showBlok of listOf(showGroup, 'bloky')) {
      const blok = obj(showBlok.blok);
      const showTopic = myTopic(showBlok);
      const st = obj(showTopic);
      const tema = obj(st.tema);
      const ext = obj(st.temaShowExtendedInfo);
      const prihl = obj(st.prihlaseniStudentaInfo);
      const odev = obj(st.odevzdaniInfo);
      const temaStav = obj(st.temaStavInfo);
      const okruhStav = obj(showBlok.okruhStavInfo);
      const lastEval = obj(ext.odevLastHodnoceni);
      const blockEval = obj(showBlok.hodnoceniBloku);
      const evaluation = Object.keys(lastEval).length > 0 ? lastEval : blockEval;
      const topicId = idOf(tema.temaIdno ?? st.temaIdno);
      const blockId = text(blok.blokIdno) ?? text(showBlok.blokIdno) ?? '-';
      const w = {
        id: `${groupId}/${blockId}/${topicId === null ? '-' : String(topicId)}`,
        subject,
        group: text(group.nazev),
        block: text(blok.blokNazev),
        block_type: text(blok.typBloku),
        mandatory:
          flag(blok.jePovinny) ?? (int(blok.povinny) === null ? null : int(blok.povinny) !== 0),
        topic: text(tema.temaNazev),
        topic_id: topicId,
        registration_opens: first(dateTime, blok.prihlaseniOdDate, blok.prihlaseniOd),
        registration_closes: first(
          dateTime,
          blok.prihlaseniDoSpoctene,
          blok.prihlaseniDoDate,
          blok.prihlaseniDo,
        ),
        registered: showTopic === null ? null : (flag(prihl.prihlasen) ?? true),
        submit_from: first(
          dateTime,
          tema.odevPovolitOdDate,
          tema.odevPovolitOd,
          odev.terminOd,
          blok.tmOdevPovolitOdDate,
          blok.tmOdevPovolitOd,
        ),
        submit_until: first(
          dateTime,
          tema.odevPovolitRadnyDoDate,
          tema.odevPovolitRadnyDo,
          tema.normalniTerminOdevzdavaniDo,
          odev.terminDo,
          blok.tmOdevPovolitRadnyDoDate,
          blok.tmOdevPovolitRadnyDo,
        ),
        submit_late_until: first(
          dateTime,
          tema.odevPovolitMezniDoSpoctene,
          tema.odevPovolitMezniDoDate,
          tema.odevPovolitMezniDo,
          blok.tmOdevPovolitMezniDoDate,
          blok.tmOdevPovolitMezniDo,
        ),
        submit_resit_until: first(
          dateTime,
          tema.odevPovolitOpravnyDoDate,
          tema.odevPovolitOpravnyDo,
          blok.tmOdevPovolitOpravnyDoDate,
          blok.tmOdevPovolitOpravnyDo,
        ),
        can_submit: flag(odev.lzeOdevzdat),
        submissions: first(int, ext.odevCelkovyPocet, prihl.pocetOdevzdanychPraci),
        state: first(text, temaStav.spTemaStav, okruhStav.spOkruhStav, tema.stav),
        state_text: first(text, temaStav.popisStavu, okruhStav.nazevStavu, okruhStav.popisStavu),
        points: first(decimal, evaluation.opravaPocetBodu, evaluation.opravaPocetBoduStr),
        max_points: first(decimal, tema.hodnMaxBodu, blok.tmHodnMaxBodu, group.hodnMaxBodu),
        result: text(evaluation.opravaVysledekKontroly) ?? text(ext.odevLastVysledekKontroly),
        evaluated_at: dateTime(evaluation.opravaDatum),
        teacher: text(evaluation.opravaUcitel),
        min_points: first(decimal, tema.hodnMinBoduAbs, blok.tmHodnMinBoduAbs),
        max_submissions: first(int, tema.odevMaxPokusu, blok.tmOdevMaxPokusu),
        group_points: first(decimal, showGroup.skupOpravaPocetBodu, ext.skupOpravaPocetBodu),
        group_max_points: first(decimal, group.hodnMaxBodu, group.hodnMaxBoduStr),
        group_min_points: first(decimal, group.hodnMinBoduAbs, group.hodnMinBoduAbsStr),
        group_passed:
          flag(showGroup.skupOpravaSplnenyPodminkyBoolean) ??
          flag(showGroup.skupOpravaSplnenyPodminky) ??
          flag(ext.skupOpravaSplnenyPodminky),
      };
      items.push({ key: semesterWorkKey(w), ...w });
    }
  }
  return items.sort(byDeadline);
}

/** By hand-in deadline, the works without one last. */
export function byDeadline(a: SemesterWork, b: SemesterWork): number {
  return (
    (a.submit_until ?? '9999').localeCompare(b.submit_until ?? '9999') || a.id.localeCompare(b.id)
  );
}

// --- subject info --------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '–',
  mdash: '—',
  hellip: '…',
};

/**
 * A teacher-written text as plain text: HTML tags dropped (a block tag becomes a line
 * break), entities decoded, CRLF to LF, spaces and tabs collapsed, each line trimmed, at
 * most one blank line in a row. Null when nothing is left.
 */
export function plainText(v: unknown): string | null {
  const t = text(v);
  if (t === null) {
    return null;
  }
  const out = t
    .replace(/<\s*(br|\/p|\/div|\/h\d|\/tr|\/ul|\/ol)\b[^>]*>/gi, '\n')
    .replace(/<\s*li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e.startsWith('#x') || e.startsWith('#X')) {
        return String.fromCodePoint(parseInt(e.slice(2), 16));
      }
      if (e.startsWith('#')) {
        return String.fromCodePoint(Number(e.slice(1)));
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return out === '' ? null : out;
}

/** "'Ing. A, Ph.D.', 'B'" (IS/STAG's quoted list) → ["Ing. A, Ph.D.", "B"]. */
export function quotedList(v: unknown): string[] {
  const t = text(v);
  if (t === null) {
    return [];
  }
  const quoted = [...t.matchAll(/'([^']*)'/g)].map((m) => (m[1] ?? '').trim());
  const items = quoted.length > 0 ? quoted : t.split(/[;,]/).map((s) => s.trim());
  return items.filter((s) => s !== '');
}

/** ZČU's placeholder where a text moved to its QRAM system: not information. */
const QRAM_PLACEHOLDER = /^U tohoto předmětu se již používá nový QRAM/i;

export interface SubjectInfo {
  subject: string;
  department: string | null;
  code: string | null;
  year: string | null;
  name: string | null;
  credits: number | null;
  taught: boolean | null;
  taught_winter: boolean | null;
  taught_summer: boolean | null;
  /** How the subject ends, as IS/STAG names it: `Zkouška`, `Zápočet`, … */
  exam_type: string | null;
  /** A credit (zápočet) is required before the exam. */
  credit_before_exam: boolean | null;
  /** `Kombinovaná`, `Písemná`, `Ústní`, … */
  exam_form: string | null;
  /** The scale of the final result (`1|2|3|4`, `S|N`) and of the credit before the exam. */
  grading_scale: string | null;
  credit_scale: string | null;
  languages: string[];
  lectures: string | null;
  practicals: string | null;
  seminars: string | null;
  guarantors: string[];
  lecturers: string[];
  tutors: string[];
  seminar_tutors: string[];
  examiners: string[];
  teachers: string[];
  url: string | null;
  requirements: string | null;
  assessment_methods: string | null;
  annotation: string | null;
  overview: string | null;
  prerequisites: string | null;
  workload: string | null;
  note: string | null;
  /** A text was cut to `max_chars`. */
  truncated: boolean;
}

/** `3` and `HOD/TYD` → "3 HOD/TYD"; null when there is none. */
function load(amount: unknown, unit: unknown): string | null {
  const n = decimal(amount);
  if (n === null || n === 0) {
    return null;
  }
  const u = text(unit);
  return u === null ? String(n) : `${String(n)} ${u}`;
}

/** A `predmety/getPredmetInfo` bean → the flat subject info; long texts cut to `maxChars`. */
export function subjectInfo(body: unknown, maxChars = 4000): SubjectInfo | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const r = body as Raw;
  const department = text(r.katedra);
  const code = text(r.zkratka);
  if (department === null && code === null) {
    return null;
  }
  let truncated = false;
  const long = (v: unknown): string | null => {
    const t = plainText(v);
    if (t === null || QRAM_PLACEHOLDER.test(t)) {
      return null;
    }
    if (t.length > maxChars) {
      truncated = true;
      return `${t.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
    }
    return t;
  };
  const guarantors = quotedList(r.garanti);
  const lecturers = quotedList(r.prednasejici);
  const tutors = quotedList(r.cvicici);
  const seminarTutors = quotedList(r.seminarici);
  const examiners = quotedList(r.examinatori);
  const notes = [long(r.poznamkaVerejna), long(r.poznamka)].filter((s): s is string => s !== null);
  const info = {
    subject: [department, code].filter((s): s is string => s !== null).join('/'),
    department,
    code,
    year: text(r.rok),
    name: text(r.nazev) ?? text(r.nazevDlouhy),
    credits: int(r.kreditu),
    taught: flag(r.maVyuku),
    taught_winter: flag(r.vyukaZS),
    taught_summer: flag(r.vyukaLS),
    exam_type: text(r.typZkousky),
    credit_before_exam: flag(r.maZapocetPredZk),
    exam_form: text(r.formaZkousky),
    grading_scale: text(r.nazevStupniceZkZp),
    credit_scale: text(r.nazevStupniceZppZk),
    languages: (text(r.vyucovaciJazyky) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
    lectures: load(r.jednotekPrednasek, r.jednotkaPrednasky),
    practicals: load(r.jednotekCviceni, r.jednotkaCviceni),
    seminars: load(r.jednotekSeminare, r.jednotkaSeminare),
    guarantors,
    lecturers,
    tutors,
    seminar_tutors: seminarTutors,
    examiners,
    teachers: [...new Set([...lecturers, ...tutors, ...seminarTutors, ...examiners])],
    url: text(r.predmetUrl),
    requirements: long(r.pozadavky),
    assessment_methods: long(r.metodyHodnotici),
    annotation: long(r.anotace),
    overview: long(r.prehledLatky),
    prerequisites: long(r.predpoklady),
    workload: long(r.casovaNarocnost),
    note: notes.length > 0 ? notes.join('\n\n') : null,
  };
  return { ...info, truncated };
}
