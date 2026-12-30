# IS/STAG

The stag connector reads a student's data from IS/STAG, the study information system of
ZČU and other Czech universities: exam and credit terms with their registration windows,
the enrolled subjects, the timetable, credit (zápočet) and exam results, semester works
with their hand-in deadlines and points, and the course catalogue's facts about a subject:
how it ends and what it requires. It has **ops only**, every one a read, and no events
of its own. Pair it with the built-in [poller](poller.md) to get an event whenever an
exam term appears, moves or is cancelled, a credit or a grade is entered, or a semester
work appears, gets a new deadline or is evaluated.

You need a student account at a university that runs IS/STAG, and the address of its
IS/STAG web services. At ZČU that is `https://stag-ws.zcu.cz/ws/services/rest2`.

## Set it up

1. **Store your login as secrets.** The connector logs in with HTTP Basic, the same
   user name and password as the university's single sign-on (at ZČU, the Orion
   account). Store them as `stag_username` and `stag_password`. See
   [Secrets](../operations/production.md#secrets).
2. **Write the manifest** below and run `oa validate agent.yaml`.
3. **Start the daemon**, or `oa reload`. At start the connector asks IS/STAG who is
   logged in and picks the student role. It logs one line such as
   `stag: student A21B0123P (FAV) at https://stag-ws.zcu.cz/ws/services/rest2`. Wrong
   credentials, an expired ticket or an account without a student role stop the
   connector with a message that names the cause, and the daemon retries with backoff.
   The password and the ticket never appear in logs, op errors or results.
4. **Try an op**: `oa run` a task that calls `whoami`, or add the poller below.

> [!TIP]
> If IS/STAG refuses your password although it works in the portal, use a ticket
> instead. Open
> `https://stag-ws.zcu.cz/ws/login?originalURL=http%3A%2F%2F127.0.0.1%3A9%2F&longTicket=1&onlyMainLoginMethod=1`
> in a browser and log in. The browser then tries to open `http://127.0.0.1:9/` and
> fails, which is expected: the address bar holds `stagUserTicket=<ticket>`. Store that
> value as `stag_ticket` and set `ticket` instead of `username` and `password`. A long
> ticket lives up to 90 days; when it expires the connector stops with "the ticket is
> invalid or expired", and you repeat this step.

## Manifest

```yaml
name: stag
exec: ["247-agent-connector-stag"]
transport: stdio
ops: [whoami, list_exam_terms, list_subjects, get_schedule, list_grades, list_semester_works, get_subject_info]
config:
  base_url: https://stag-ws.zcu.cz/ws/services/rest2   # required
  username: "${secrets.stag_username}"                 # the university login …
  password: "${secrets.stag_password}"                 # … and its password
  # ticket: "${secrets.stag_ticket}"                   # or a ticket from /ws/login instead
  # os_cislo: A21B0123P                                # only when the account has several studies
  lang: cs                                             # cs | en
  timeout: 30000                                       # per request, ms
restart: { base: 10s, max: 30m }
```

The slow `restart` backoff keeps a wrong password from hammering the university's login
while you fix the secret.

### Config keys

| Key | Default | Meaning |
|---|---|---|
| `base_url` | required | the IS/STAG web services of your university. `https://stag-ws.zcu.cz/ws/services/rest2`; the host alone or `…/ws` also work, the connector appends the rest |
| `username`, `password` | none | the university login; set together |
| `ticket` | none | a user ticket from the IS/STAG login page, instead of `username` and `password` |
| `os_cislo` | the active student role | your personal number (osobní číslo). Needed only when the account has several active studies, such as a bachelor's and a master's; the start-up error lists them |
| `lang` | `cs` | language of the names IS/STAG returns (subjects, kinds of term, states of semester works): `cs` or `en` |
| `timeout` | `30000` | per request, in milliseconds |

Set exactly one way to log in: `username` with `password`, or `ticket`.

## Ops

| Op | Arguments | Returns |
|---|---|---|
| `whoami` | none | `{ os_cislo, user_name, name, first_name, last_name, email, faculty }` |
| `list_exam_terms` | `subject` (`KIV/UPS` or `UPS`), `upcoming` (only terms from today on), `registered` (only terms you are registered for); all optional | `{ terms: [ … ] }`, the exam and credit terms of your subjects, registered or not, sorted by start |
| `list_subjects` | `year` (`2026` is the academic year 2026/2027), `semester` (`ZS`, `LS` or `any`); default the current ones | `{ year, semester, subjects: [{ subject, department, code, name, year, credits, status, exam_type, completion, recognized }] }`. ZČU leaves `exam_type` and `completion` empty here; `list_grades` has the completion state |
| `get_schedule` | `year`, `semester` (`ZS` or `LS`), default the current ones; or `from` and `to` (`YYYY-MM-DD`, together) for every dated action in that range; `all_dates` lists each date of a weekly action | `{ year, semester, from, to, actions: [ … ] }` |
| `list_grades` | `year`, `semester` (`ZS` or `LS`), `subject`; default every year and both semesters | `{ year, semester, grades: [ … ] }`, one item per subject with the credit and the exam side by side, sorted by year, semester and subject |
| `list_semester_works` | `year`, `semester` (`ZS` or `LS`), default the current ones, plus the previous semester while its exam period runs; `subject`; `only_mine` (only where you have a topic or a submission) | `{ year, semester, periods, works: [ … ] }`, one item per block of a group, sorted by hand-in deadline; `periods` lists each `{ year, semester }` that was read |
| `get_subject_info` | `subject` (`KIV/SU`, required), `year` (default the current one), `max_chars` (default 4000) | one subject from the course catalogue: `{ subject, name, credits, exam_type, credit_before_exam, requirements, … }`, see below |

Dates are `YYYY-MM-DD` and times `YYYY-MM-DDTHH:MM`, in the university's local time
(Europe/Prague) without an offset. A field IS/STAG leaves empty is `null`.

### An exam term

| Field | Meaning |
|---|---|
| `key` | `<id>@<hash>`. The hash covers the date, the times, the building and room, the three registration dates and the cancellation. It changes when one of them does, and stays when only the occupancy or your registration changes |
| `id` | IS/STAG's term id |
| `subject`, `department`, `subject_code` | `KIV/UPS`, `KIV`, `UPS` |
| `year`, `semester` | the academic year and `ZS` or `LS` |
| `kind` | IS/STAG's name for it, such as `Zkouška` or `Zápočet` |
| `retake` | a resit term (opravný) |
| `date`, `time_from`, `time_to`, `start`, `end` | when it takes place |
| `building`, `room`, `location` | where; `location` is both together |
| `capacity`, `occupied` | places in total and taken |
| `registration_opens`, `registration_closes`, `unregistration_closes` | the registration window and the last moment to unregister |
| `registration` | `not_open_yet`, `open`, `closed` or `cancelled`, at the time of the call |
| `registered`, `in_queue` | you are registered, or in the waiting queue |
| `can_change`, `reason` | whether IS/STAG lets you register or unregister now, and its reason when not |
| `cancelled` | the term was cancelled; IS/STAG lists a cancelled term only when you were registered for it |
| `teacher`, `note` | the examiner and the term's note |

### A grade

| Field | Meaning |
|---|---|
| `key` | `<subject>/<year>/<semester>@<hash>`, such as `KIV/UPS/2026/ZS@3f2a…`. The hash covers the credit result and date, the exam result, date and points, and both attempts. It stays when only the teacher's name changes |
| `subject`, `department`, `code` | `KIV/UPS`, `KIV`, `UPS` |
| `year`, `semester` | the academic year and `ZS` or `LS` of the enrolment |
| `credit_type`, `credit_result`, `credit_date`, `credit_attempt`, `credit_teacher` | the credit (zápočet): its grading scale (empty at ZČU), the result (`S` granted, `N` not granted), when, which attempt (`0` before the first), and who entered it |
| `credit_recognized` | the credit was recognized from earlier studies |
| `exam_type`, `exam_result`, `exam_date`, `exam_attempt`, `exam_points`, `exam_teacher` | the exam: its grading scale, the result on that scale, when, which attempt (`0` before the first), the points when the subject gives them, and who entered it |
| `completion` | the state of the subject: `A` completed (absolvoval), `S` still in progress (studuje), including a subject whose semester has not started |
| `recognized` | the whole subject was recognized |

A subject you have enrolled in but not yet been graded in is listed with the result fields
`null` and the attempts `0`. In a template `0` counts as true, so test an attempt with
`` exam_attempt > `0` `` before you print it.

The grading scale is a code that lists its grades. IS/STAG's own list
(`znamky/typyHodnoceni`) has these:

| Scale | Grades |
|---|---|
| `1\|2\|3\|4` | `1` výborně, `2` velmi dobře, `3` dobře, `4` nevyhověl (fail) |
| `S\|N` | `S` splněno (passed), `N` nesplněno (fail) |
| `P\|N` | `P` prospěl (passed), `N` neprospěl (fail) |

A subject without a graded exam, such as one that ends with a credit only, shows the
`S|N` scale and `exam_result: "S"` once passed.

### A semester work

IS/STAG's teaching support (Podpora výuky) arranges semester works in groups of students,
blocks and topics. Each item is one block of a group: an assignment such as a semester
project or a lab report, with the topic you chose when the block has topics.

| Field | Meaning |
|---|---|
| `key` | `<id>@<hash>`. The hash covers the block and topic names, the registration window, the four hand-in deadlines, the state, the points and the result. It stays when you only submit another version |
| `id` | `<group id>/<block id>/<topic id>`, with `-` for no topic |
| `subject`, `group`, `block`, `block_type`, `mandatory` | `KIV/UPS`, the group's and the block's names, IS/STAG's block type, and whether the block is mandatory |
| `topic`, `topic_id`, `registered` | your topic and whether you are registered for it; `null` when the block has none |
| `registration_opens`, `registration_closes` | the window to pick a topic |
| `submit_from`, `submit_until`, `submit_late_until`, `submit_resit_until` | when hand-in opens, the regular deadline, the late deadline and the resubmission deadline; a topic's own dates win over the block's |
| `can_submit`, `submissions` | whether IS/STAG accepts a hand-in now, and how many you have made |
| `state`, `state_text` | IS/STAG's state code and its text, such as `Práce odevzdána, čeká na opravu` |
| `points`, `max_points`, `result`, `evaluated_at`, `teacher` | the last evaluation: points, the maximum, the result of the check, when, and by whom |
| `min_points`, `max_submissions` | the minimum points of the block or topic, and how many hand-ins it allows |
| `group_points`, `group_max_points`, `group_min_points`, `group_passed` | the group as a whole, often the whole subject: your points so far, the maximum, the minimum to pass, and whether you have met the group's conditions. The same on every block of the group |

These are the only interim points IS/STAG's web services give a student. A teacher who
records points in Courseware, Moodle or a spreadsheet leaves them empty here.

### Subject info

`get_subject_info` reads the public course catalogue (`predmety/getPredmetInfo`). It sends
only the subject, the year and `lang`, nothing about you.

| Field | Meaning |
|---|---|
| `subject`, `department`, `code`, `year`, `name`, `credits` | `KIV/SU`, `KIV`, `SU`, `2026`, `Strojové učení`, `6` |
| `taught`, `taught_winter`, `taught_summer` | whether it is taught this year, in the winter (ZS) and in the summer (LS) semester |
| `exam_type` | how it ends, as IS/STAG names it: `Zkouška` (an exam) or `Zápočet` (a credit only); other names, such as a graded credit, pass through unchanged |
| `credit_before_exam` | a credit is required before the exam: `true` for an exam course, `false` for a credit-only one |
| `exam_form` | the form of the exam, such as `Kombinovaná` (written and oral); `null` when the catalogue has none |
| `grading_scale`, `credit_scale` | the scale of the final result (`1\|2\|3\|4`, or `S\|N` for a credit-only subject) and of the credit before the exam (`S\|N`, `null` without one) |
| `languages` | the teaching languages, such as `["Čeština"]` |
| `lectures`, `practicals`, `seminars` | the teaching load, such as `3 HOD/TYD` (hours a week); `null` when there is none |
| `guarantors`, `lecturers`, `tutors`, `seminar_tutors`, `examiners` | names by role; `teachers` is everyone who teaches, without duplicates |
| `url` | the subject's own web page, when the catalogue has one |
| `requirements` | the teachers' requirements on the student (požadavky): what earns the credit and how the exam runs |
| `assessment_methods` | the assessment methods; `null` at ZČU, where the catalogue points to its QRAM system instead |
| `annotation`, `overview`, `prerequisites`, `workload`, `note` | the annotation, the syllabus, the expected knowledge, the time demands, and the public note |
| `truncated` | a text was cut to `max_chars` |

The texts are plain text: HTML dropped, Windows line ends and runs of spaces collapsed,
paragraphs kept. Each is cut to `max_chars` with `…`. A subject the catalogue does not
know for that year fails with `no subject KIV/XYZ in IS/STAG for the academic year 2026`.

### A timetable action

`{ id, subject, name, kind, kind_short, day, weekday, time_from, time_to, week, week_from,
week_to, date, date_from, date_to, building, room, location, teachers, semester,
cancelled, not_held_on, note }`. A weekly action has `weekday` (1 is Monday) and `week`
(`Každý` every week, `Sudý` even, `Lichý` odd, `Jiný` other weeks); a one-off action such
as an exam has `date`, and at ZČU no `id`. Weekly actions come first, by weekday and time,
then the dated ones.

`not_held_on` lists the dates on which IS/STAG says the action does not take place, such
as a lecture that falls on a holiday. `cancelled` is `true` when the action does not take
place at all, or when a dated action does not take place on its date; a weekly action
with a few dates off stays `false`.

### Failures

IS/STAG that cannot be reached, a rate limit (`429`), a timeout, and a `5xx` answer are
[transient](../tasks/connector.md#failures): the run is retried under the task's `retry`
policy. Every op only reads, so a retry is always safe. Wrong credentials or an expired
ticket (`401`), a refused access (`403`), a missing parameter and an answer that is not
JSON fail the run without retry, with IS/STAG's own text in the error, for example
`help/getStagUserListForActualUserV2: authentication failed: IS/STAG refused the username and password (IS/STAG: Unauthorized - K volání této služby je potřeba se přihlásit) (401)`.

## Events, through the poller

```yaml
name: stag_exam_terms
builtin: poller
config:
  schedule: "*/15 * * * *"
  tz: Europe/Prague
  connector: stag
  op: list_exam_terms
  items: terms
  item_key: key
  event: stag.exam_term_changed
  first_run: skip
  keep: 2000
```

Every 15 minutes this emits `stag.exam_term_changed` with the term as payload for every
term whose key it has not seen: a new term, a moved one, a changed registration window
or a cancellation. `first_run: skip` remembers the terms that exist when you install it
without emitting them. A term that only fills up emits nothing.

To hear when registration opens, key by the registration state instead. This poller
emits `stag.exam_term_registration` when a term's state becomes `open` (and on every
other change of state, which a task can filter):

```yaml
name: stag_registration
builtin: poller
config:
  schedule: "*/15 * * * *"
  connector: stag
  op: list_exam_terms
  args: { upcoming: true }
  items: terms
  item_key: "join('@', [to_string(id), registration])"
  event: stag.exam_term_registration
  first_run: skip
```

A task that posts each changed term to the chat connector ([chat](chat.md)):

```yaml
tasks:
  - name: notify_exam_term
    trigger: { kind: event, type: stag.exam_term_changed }
    retry: { attempts: 3, backoff: exponential, base: 30s }
    action:
      kind: connector
      connector: chat
      op: send
      args:
        ref: "stag:${event.payload.key}"
        text: |
          ${event.payload.cancelled && 'CANCELLED: ' || ''}${event.payload.subject} ${event.payload.kind || 'term'}
          When: ${event.payload.start || event.payload.date}, ${event.payload.location || 'room not set'}
          Places: ${event.payload.occupied || `0`}/${event.payload.capacity || '?'}
          Registration: ${event.payload.registration}, closes ${event.payload.registration_closes || '-'}
```

The `ref` makes a retried run post the message once. For the registration poller, add
`filter: "payload.registration == 'open'"` to the trigger.

### Grades and credits

```yaml
name: stag_grades
builtin: poller
config:
  schedule: "*/30 * * * *"
  tz: Europe/Prague
  connector: stag
  op: list_grades
  items: "grades[?credit_result || exam_result]"
  item_key: key
  event: stag.grade_changed
  first_run: skip
  keep: 2000
```

Every 30 minutes this emits `stag.grade_changed` with the grade as payload when a credit
is granted, a grade is entered or changed, or a new attempt is recorded. The `items`
filter leaves out subjects without any result, so enrolling in a new semester emits
nothing. A task can post it:

```yaml
tasks:
  - name: notify_grade
    trigger: { kind: event, type: stag.grade_changed }
    retry: { attempts: 3, backoff: exponential, base: 30s }
    action:
      kind: connector
      connector: chat
      op: send
      args:
        ref: "stag:${event.payload.key}"
        text: |
          ${event.payload.subject} (${event.payload.year} ${event.payload.semester})
          Credit: ${event.payload.credit_result == 'S' && 'granted' || event.payload.credit_result == 'N' && 'not granted' || event.payload.credit_result || '-'}
          Exam: ${contains(['S', 'P'], event.payload.exam_result) && 'passed' || contains(['N', '4'], event.payload.exam_result) && join('', [event.payload.exam_result, ' (failed)']) || event.payload.exam_result || '-'}
          Subject: ${event.payload.completion == 'A' && 'completed' || 'not completed yet'}
```

To follow only the subjects you have not completed yet, call `list_grades` with the
current `year` and keep `grades[?completion != 'A']`.

### Semester works

```yaml
name: stag_semester_works
builtin: poller
config:
  schedule: "0 * * * *"
  tz: Europe/Prague
  connector: stag
  op: list_semester_works
  items: works
  item_key: key
  event: stag.semester_work_changed
  first_run: skip
  keep: 2000
```

Every hour this emits `stag.semester_work_changed` with the work as payload when a new
block appears, a deadline moves, the state changes (for example from submitted to
accepted) or a work is evaluated. A task can post it:

```yaml
tasks:
  - name: notify_semester_work
    trigger: { kind: event, type: stag.semester_work_changed }
    retry: { attempts: 3, backoff: exponential, base: 30s }
    action:
      kind: connector
      connector: chat
      op: send
      args:
        ref: "stag:${event.payload.key}"
        text: |
          ${event.payload.subject}: ${event.payload.block || 'semester work'}
          State: ${event.payload.state_text || event.payload.state || '-'}
          Hand in by: ${event.payload.submit_until || '-'}
```

A reminder before a deadline is a cron task that calls `list_semester_works` and filters
the works whose `submit_until` falls in the next days.

## Traps

- **Several studies.** An account with a finished bachelor's and a running master's has
  two student roles. The connector takes the active one; when both are active it stops
  and lists them, and you set `os_cislo`.
- **The semester switches by IS/STAG's calendar.** Without `year` and `semester`,
  `list_subjects`, `get_schedule` and `list_semester_works` use IS/STAG's current period,
  which moves to the next semester on the university's own dates, not on 1 February or
  1 September: the winter semester ends on the last teaching day in December, before its
  exam period. `list_semester_works` therefore reads the previous semester too until its
  exam period ends. `list_grades` reads every year, so a resit in September still shows.
- **Semester works come from a service IS/STAG does not guarantee.** IS/STAG documents
  `podporaVyuky/getStavSP` as subject to change without notice. If an IS/STAG upgrade
  changes it, `list_semester_works` may return fewer fields filled, or fail.
- **Only works kept in IS/STAG.** A course that collects its assignments in Moodle or
  Courseware has no semester works here. The answer is then an empty `works`, not an
  error, so a reminder built on it stays silent. Run the op once and check that your
  assignments are in it before you rely on it.
- **Polling interval.** IS/STAG is the university's production system. Poll every 15
  minutes or slower; terms rarely change faster than that.
