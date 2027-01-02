import { z } from 'zod';

import { defineTool, toJson, type ToolDef } from '@247-agent/connector-sdk';

import type { StagOps } from './ops.js';

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');
const year = z.string().regex(/^\d{4}$/, 'an academic year such as 2026');

/** The ops this connector registers, in the order `tools/list` returns them. Every op reads. */
export function stagTools(o: StagOps): ToolDef[] {
  return [
    defineTool({
      name: 'whoami',
      description:
        'The student the connector reads for. Returns {os_cislo, user_name, name, first_name, last_name, email, faculty}.',
      handler: async () => toJson(await o.whoami()),
    }),
    defineTool({
      name: 'list_exam_terms',
      description:
        "Exam and credit terms of the student's subjects, registered or not, sorted by start. Returns {terms: [{key, id, subject, department, subject_code, year, semester, kind, retake, date, time_from, time_to, start, end, building, room, location, capacity, occupied, registration_opens, registration_closes, unregistration_closes, registration, registered, can_change, reason, in_queue, cancelled, teacher, note}]}; key = <id>@<hash of date, times, room, registration window and cancellation>.",
      input: {
        subject: z.string().min(1).optional(),
        upcoming: z.boolean().optional(),
        registered: z.boolean().optional(),
      },
      handler: async (args) => toJson(await o.listExamTerms(args)),
    }),
    defineTool({
      name: 'list_subjects',
      description:
        'The subjects the student is enrolled in for an academic year and semester (default: the current ones; semester "any" for both). Returns {year, semester, subjects: [{subject, department, code, name, year, credits, status, exam_type, completion, recognized}]}; ZČU leaves exam_type and completion empty, list_grades has the completion.',
      input: {
        year: year.optional(),
        semester: z.enum(['ZS', 'LS', 'any']).optional(),
      },
      handler: async (args) => toJson(await o.listSubjects(args)),
    }),
    defineTool({
      name: 'get_schedule',
      description:
        "The student's timetable for an academic year and semester (default: the current ones), or every dated action between from and to (YYYY-MM-DD, together). Returns {year, semester, from, to, actions: [{id, subject, name, kind, kind_short, day, weekday, time_from, time_to, week, week_from, week_to, date, date_from, date_to, building, room, location, teachers, semester, cancelled, note}]}.",
      input: {
        year: year.optional(),
        semester: z.enum(['ZS', 'LS']).optional(),
        from: isoDate.optional(),
        to: isoDate.optional(),
        all_dates: z.boolean().optional(),
      },
      handler: async (args) => toJson(await o.getSchedule(args)),
    }),
    defineTool({
      name: 'list_grades',
      description:
        "The student's credit (zápočet) and exam results per subject for every academic year, or one year and semester when given. Returns {year, semester, grades: [{key, subject, department, code, year, semester, credit_type, credit_result, credit_date, credit_attempt, credit_teacher, credit_recognized, exam_type, exam_result, exam_date, exam_attempt, exam_points, exam_teacher, completion, recognized}]}; key = <subject>/<year>/<semester>@<hash of the results, dates, attempts and points>. Results are codes: credit_result S granted, N not; exam_result 1-4 (4 fails) or S/N, P/N; exam_type and credit_type hold the scale, such as '1|2|3|4' or 'S|N'; completion A completed, S in progress.",
      input: {
        year: year.optional(),
        semester: z.enum(['ZS', 'LS']).optional(),
        subject: z.string().min(1).optional(),
      },
      handler: async (args) => toJson(await o.listGrades(args)),
    }),
    defineTool({
      name: 'list_semester_works',
      description:
        "Semester works (IS/STAG's Podpora výuky: groups, blocks, topics) for an academic year and semester (default: the current ones, and the previous semester while its exam period runs), one item per block with the student's topic. Returns {year, semester, periods: [{year, semester}], works: [{key, id, subject, group, block, block_type, mandatory, topic, topic_id, registration_opens, registration_closes, registered, submit_from, submit_until, submit_late_until, submit_resit_until, can_submit, submissions, state, state_text, points, max_points, result, evaluated_at, teacher}]}; key = <id>@<hash of names, windows, deadlines, state and result>.",
      input: {
        year: year.optional(),
        semester: z.enum(['ZS', 'LS']).optional(),
        subject: z.string().min(1).optional(),
        only_mine: z.boolean().optional(),
      },
      handler: async (args) => toJson(await o.listSemesterWorks(args)),
    }),
    defineTool({
      name: 'get_subject_info',
      description:
        "Public facts about one subject from IS/STAG's course catalogue for an academic year (default: the current one): how it ends and what a student must do. Returns {subject, department, code, year, name, credits, taught, taught_winter, taught_summer, exam_type ('Zkouška', 'Zápočet', …), credit_before_exam, exam_form, grading_scale, credit_scale, languages, lectures, practicals, seminars, guarantors, lecturers, tutors, seminar_tutors, examiners, teachers, url, requirements, assessment_methods, annotation, overview, prerequisites, workload, note, truncated}; texts are plain text cut to max_chars (default 4000) each, truncated says whether one was cut. An unknown subject fails.",
      input: {
        subject: z
          .string()
          .regex(/^\s*[A-Za-z0-9]+\/[A-Za-z0-9]+\s*$/, 'department/code, such as KIV/SU'),
        year: year.optional(),
        max_chars: z.number().int().min(100).max(100_000).optional(),
      },
      handler: async (args) => toJson(await o.getSubjectInfo(args)),
    }),
  ];
}
