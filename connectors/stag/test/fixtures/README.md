# IS/STAG fixtures

Each file is one HTTP answer as an envelope: `{source, service, query, status,
content_type, www_authenticate?, body}`. `source` says where it came from; the table
repeats it. No file holds data of a real person.

| File | Origin |
|---|---|
| `kalendar-getAktualniObdobiInfo.json` | **real**, captured anonymously from `stag-ws.zcu.cz` (a public service) |
| `anonymous-help-getStagUserListForActualUserV2.json` | **real**, the anonymous `401` with `WWW-Authenticate: Basic realm="STAGWS"` |
| `anonymous-terminy-getTerminyProStudenta.json` | **real**, the anonymous `401` (sent with the placeholder `osCislo=X00000`) |
| `anonymous-rozvrhy-getRozvrhByStudent.json` | **real**, the anonymous `401` of a service that is open by default but closed at ZČU |
| `missing-parameter-predmety-getPredmetyByStudent.json` | **real**, the `500` for a missing `semestr`, which IS/STAG checks before the login |
| `anonymous-znamky-getZnamkyByStudent.json` | **real**, the anonymous `401` of the grades service (sent with the placeholder `osCislo=X00000`) |
| `missing-parameter-podporaVyuky-getStavSP.json` | **real**, the `500` for a missing `lang`: IS/STAG asked for `rokVarianty`, `semestr` and `lang` in turn, all before the login |
| `anonymous-podporaVyuky-getStavSP.json` | **real**, the anonymous `401` once those three are given |
| `help-getStagUserListForActualUserV2.json` | synthesized from the OpenAPI schema `WSStagUserListV2` and the login documentation's example (`aktivni`) |
| `terminy-getTerminyProStudenta.json` | synthesized from `WSTerminProStudentaListBean`: five terms, with an open, a closed and a not yet open registration window, a cancelled term the student is registered for, and a full one with the student in the queue |
| `predmety-getPredmetyByStudent.json` | synthesized from `WSPredmetStudentaListBean`, with `typZk` and `stavAbsolvovani` null as ZČU returned them |
| `rozvrhy-getRozvrhByStudent.json` | synthesized from `WSRozvrhBean`: two weekly actions and one dated, cancelled exam |
| `predmety-getPredmetInfo-KIV-SU.json`, `-KIV-DB2`, `-KMA-MSM`, `-KIV-TSP1`, `-UJP-AC2` | **real**, the public subject info of five ZČU subjects for 2026 (two exam courses with a credit before the exam, two credit-only courses, a language course); only the teachers' names and ids are replaced, also inside the texts |
| `predmety-getPredmetInfo-unknown.json` | **real**, the `204` with no body for a subject that does not exist |
| `missing-parameter-predmety-getPredmetInfo.json` | **real**, the `500` for a missing `katedra` |
| `znamky-typyHodnoceni.json` | **real**, IS/STAG's list of grading scales (a public service): `1\|2\|3\|4`, `S\|N`, `P\|N`, `D\|N` with each grade's name and whether it is a pass |
| `znamky-getZnamkyByStudent.json` | synthesized from `WSHromadnaZnamkaListBean` in the value forms ZČU returned in production: a granted credit with the exam still open, a subject with nothing graded yet, a credit plus a graded exam with points (completed), and a subject passed on the `S\|N` scale (completed) |
| `podporaVyuky-getStavSP.json` | synthesized from `SPShowPageInfo`: a project block with a chosen topic (submitted, waiting for evaluation), a report block without topics whose hand-in opens at an epoch-millisecond instant, and an evaluated assignment with points |
| `wrong-password-help-getStagUserListForActualUserV2.json` | synthesized: assumed equal to the anonymous `401` |
| `captured/` | empty until someone runs `scripts/capture-fixtures.mjs` with a student login (`../../README.md`) |

The schema is IS/STAG's own: `https://stag-ws.zcu.cz/ws/services/rest2/openapi.json` (and
`?_wadl`). It fixes field names and types but not the value forms, so the synthesized
files use what the real anonymous capture shows (dates as `{"value": "d.m.yyyy"}`) and
what other IS/STAG clients document (times as `"09:00"` or `{"value": "10:05"}`,
date-times as `"d.m.yyyy H:mm"`).

Confirmed in production at ZČU (2026-12-19, a real student login; no response was
captured, so these are observations, not fixtures):

- HTTP Basic with the university (Orion) password logs in; the student role's
  `userName` works as `stagUser` for the terms, subjects and grades;
- `list_exam_terms`, `list_subjects` and `list_grades` answers parse without error;
- in the grades, `zppzk_*` is the credit (zápočet) and `zk_*` the exam;
  `zppzk_hodnoceni` is `S` for a granted credit; `zppzk_typ_hodnoceni` is null, also on
  a row with a credit result;
- `zk_typ_hodnoceni` is the grading scale, `1|2|3|4` or `S|N`, not a name; an exam result
  on `S|N` is `S`;
- `stavAbsolvovani` in the grades is `A` for a completed subject and `S` for one in
  progress, including a summer subject that has not started;
- `predmety/getPredmetyByStudent` returns `typZk` and `stavAbsolvovani` null for every
  subject; `uznano` is filled.

The grading scales and the names of their grades are the real answer of
`znamky/typyHodnoceni` (above).

The subject info forms rest on the five real captures: `typZkousky` is `Zkouška` or
`Zápočet`; `maZapocetPredZk` is `ANO` or `NE`; `formaZkousky` is `Kombinovaná` or null;
`vyukaZS`, `vyukaLS`, `maVyuku` are `A`/`N`; `nazevStupniceZkZp` is `1|2|3|4` or `S|N`
and `nazevStupniceZppZk` `S|N` or null; names come as a quoted list (`'A', 'B'`); the texts
are plain text with `\r\n`, no HTML seen; `metodyHodnotici` and `ziskaneZpusobilosti`
hold ZČU's QRAM placeholder; without `rok` the service answers for the current year.
Other names in `typZkousky` (a graded credit) and HTML in the texts are assumed possible
and handled, not seen.

The facts that still rest on assumptions:

- the value forms of `datum`, `casOd`, `zacatekPrihlasovani`, the deadlines, and of the
  timetable's `hodinaSkutOd`, `datumOd`, `datumDo`;
- `platnost` other than `"A"` marks a cancelled term;
- `zapsan`, `lzeZapsatOdepsat`, `frontaZapsan` are JSON booleans (the reader also takes
  `"A"`/`"N"`);
- `nekonaSe` non-empty and not `"N"` marks a timetable action that does not take place;
- the role list carries `aktivni`, and a student's `userName` is what `stagUser` takes;
- `datumOd`/`datumDo` accept `d.m.yyyy`;
- a wrong password gets the same `401` as no login;
- in the grades, a credit not granted is `N`; a graded exam result is `1` to `4` on
  `1|2|3|4`, as `znamky/typyHodnoceni` lists (none seen yet); `zk_body` is a number as a
  string; `stavAbsolvovani` has a third value `N` (not completed) that was not seen;
  `zppzk_pokus`, `zk_pokus` and the dates were not checked;
- the group totals of the semester works (`skupOpravaPocetBodu`,
  `skupOpravaSplnenyPodminky[Boolean]`, `hodnMinBoduAbs`) as the fixture fills them;
- the date-times of the semester works (`date-time` in the schema) come as
  `{"value": "d.m.yyyy H:mm"}`, a zoned ISO string or epoch milliseconds: the reader takes
  all three, and the fixture mixes them;
- in the semester works, the student's topic is `mojeVybraneTema`, the evaluation is
  `odevLastHodnoceni` for a topic and `hodnoceniBloku` for a block without topics, and
  the state codes look like `ODEVZDANO` (the schema gives no enum).

The JSON files are listed in `.prettierignore`: they stay as captured.
