# IS/STAG fixtures

Each file is one HTTP answer as an envelope: `{source, service, query, status,
content_type, www_authenticate?, body}`. `source` says where it came from; the table
repeats it. No file holds data of a real person.

| File | Origin |
|---|---|
| `kalendar-getAktualniObdobiInfo.json` | **real**, captured anonymously from `stag-ws.zcu.cz` (a public service) |
| `anonymous-help-getStagUserListForActualUserV2.json` | **real**, the anonymous `401` with `WWW-Authenticate: Basic realm="STAGWS"` |
| `invalid-ticket-help-getStagUserListForActualUserV2.json` | **real**, the `401` for a ticket IS/STAG does not know, recorded by the capture script on 2026-12-21; its text differs from the anonymous one |
| `anonymous-terminy-getTerminyProStudenta.json` | **real**, the anonymous `401` (sent with the placeholder `osCislo=X00000`) |
| `anonymous-rozvrhy-getRozvrhByStudent.json` | **real**, the anonymous `401` of a service that is open by default but closed at ZČU |
| `missing-parameter-predmety-getPredmetyByStudent.json` | **real**, the `500` for a missing `semestr`, which IS/STAG checks before the login |
| `anonymous-znamky-getZnamkyByStudent.json` | **real**, the anonymous `401` of the grades service (sent with the placeholder `osCislo=X00000`) |
| `missing-parameter-podporaVyuky-getStavSP.json` | **real**, the `500` for a missing `lang`: IS/STAG asked for `rokVarianty`, `semestr` and `lang` in turn, all before the login |
| `anonymous-podporaVyuky-getStavSP.json` | **real**, the anonymous `401` once those three are given |
| `predmety-getPredmetInfo-KIV-SU.json`, `-KIV-DB2`, `-KMA-MSM`, `-KIV-TSP1`, `-UJP-AC2` | **real**, the public subject info of five ZČU subjects for 2026 (two exam courses with a credit before the exam, two credit-only courses, a language course); only the teachers' names and ids are replaced, also inside the texts |
| `predmety-getPredmetInfo-unknown.json` | **real**, the `204` with no body for a subject that does not exist |
| `missing-parameter-predmety-getPredmetInfo.json` | **real**, the `500` for a missing `katedra` |
| `znamky-typyHodnoceni.json` | **real**, IS/STAG's list of grading scales (a public service): `1\|2\|3\|4`, `S\|N`, `P\|N`, `D\|N` with each grade's name and whether it is a pass |
| `help-getStagUserListForActualUserV2.json` | synthesized from the OpenAPI schema `WSStagUserListV2` in the forms of a real student login: one `ST` role without `aktivni`, `userName` equal to `osCislo`, a title before the name |
| `terminy-getTerminyProStudenta.json` | synthesized from `WSTerminProStudentaListBean` in the real forms: five terms, with an open, a closed and a not yet open registration window, a cancelled term the student is registered for, and a full one with the student in the queue (no registration start, as on every real term) |
| `predmety-getPredmetyByStudent.json` | synthesized from `WSPredmetStudentaListBean`, with `typZk` and `stavAbsolvovani` null as ZČU returns them |
| `rozvrhy-getRozvrhByStudent.json` | synthesized from `WSRozvrhBean` in the real forms: two weekly actions, one with a dated note that it takes place, and one dated exam without `roakIdno` that does not take place |
| `znamky-getZnamkyByStudent.json` | synthesized from `WSHromadnaZnamkaListBean` in the real forms: a granted credit with the exam still open, a subject with nothing graded yet, a credit plus a graded exam with points (completed), and a subject passed on the `S\|N` scale without a credit part (completed) |
| `podporaVyuky-getStavSP.json` | synthesized from `SPShowPageInfo`: a project block with a chosen topic (submitted, waiting for evaluation), a report block without topics whose hand-in opens at an epoch-millisecond instant, and an evaluated assignment with points |
| `wrong-password-help-getStagUserListForActualUserV2.json` | synthesized: assumed equal to the anonymous `401` |
| `captured/` | the capture script's output (`../../README.md`), git-ignored but for `.gitkeep` |

The schema is IS/STAG's own: `https://stag-ws.zcu.cz/ws/services/rest2/openapi.json` (and
`?_wadl`). It fixes field names and types but not the value forms; the forms in the
synthesized files are the ones a real student login returned (below), with invented values.

## Captures stay local

`scripts/capture-fixtures.mjs` writes to `captured/`, which git ignores except for
`.gitkeep`. Even anonymized, a capture of the student-specific services is that student's
academic record (subjects, grades, timetable, registered terms), and the repository is
public. `ops.test.ts` runs its `captured responses` block over whatever is in `captured/`
on the machine that captured it. To publish an answer that holds nothing personal, such as
a refusal or a public service, read it in full and move it to `test/fixtures/` by hand.

## Confirmed in production

At ZČU with a real student login, on 2026-12-19 (observed, nothing captured) and on
2026-12-21 (captured with `--login`, kept local). These are forms, not values:

- HTTP Basic with the university (Orion) password logs in; so does a ticket from the
  browser login;
- the identity answer has one role per study; a student role has `role: "ST"`, `osCislo`,
  `userName` equal to `osCislo` (what `stagUser` takes), `fakulta`, and **no `aktivni`**:
  the reader takes a role without it as active;
- in the exam terms: `datum` is `{"value": "d.m.yyyy"}`; `casOd` and `casDo` are bare
  `"HH:MM:SS"`; `deadlineDatumPrihlaseni` and `deadlineDatumOdhlaseni` are
  `{"value": "d.m.yyyy H:mm"}`; `zacatekPrihlasovani` was null on every term; `limit` and
  `obsazeni` are numbers as strings; `zapsan`, `lzeZapsatOdepsat`, `frontaZapsan` are JSON
  booleans; `platnost` was `A` and `typTerminu` `Zkouška` on every term; `mistnost` is the
  room number alone, `budova` the building; the teacher bean also carries e-mail, phone,
  a link to the teacher's page and office;
- in the timetable: `hodinaSkutOd`, `hodinaSkutDo` are `{"value": "HH:MM"}`; `datumOd`,
  `datumDo` and a dated action's `datum` are `{"value": "d.m.yyyy"}`; `tyden` is `Každý` or
  `Jiný`; a dated exam has `roakIdno`, `statut`, `hodinaOd`, `hodinaDo` null,
  `typAkceZkr: "Zkouška"` and still a `den`; `nekonaSe` is null or a dated note,
  `"d.m.yyyy: Koná se"` on a weekly action that does take place that day; `owner` is a
  staff user name; `vsichniUciteleUcitIdno` is one id or a
  comma-separated list;
- `datumOd`/`datumDo` in `d.m.yyyy` select a date range: every action came back dated
  inside it;
- `predmety/getPredmetyByStudent` returns `typZk` and `stavAbsolvovani` null; `uznano` is
  `A`/`N`, `statut` `A`, `B` or `C`, `kredity` a number;
- in the grades, `zppzk_*` is the credit (zápočet) and `zk_*` the exam; a result not yet
  entered is `""`, not null, with the attempt `"0"`; on a subject without a credit part
  every `zppzk_*` is null; `zppzk_hodnoceni` is `S` for a granted credit;
  `zppzk_typ_hodnoceni` is `""` or null; `zk_typ_hodnoceni` is the scale, `1|2|3|4` or
  `S|N`; an exam result on `S|N` is `S`; `zk_datum`, `zppzk_datum` are bare strings in
  the Czech date form; `zk_body` is a decimal string with two places; `stavAbsolvovani` is
  `A` (completed) or `S` (in progress);
- `podporaVyuky/getStavSP` answers `{"skupiny": [], "bylyOdstranenyNejakeSkupiny": …}`
  for a student without semester works;
- an unknown ticket gets a `401` with `WWW-Authenticate: Basic realm="STAGWS"` and its own
  text; the text of the anonymous `401` came in Czech on 2026-12-19 and in English on
  2026-12-21, so the connector quotes it and never parses it.

The grading scales and the names of their grades are the real answer of
`znamky/typyHodnoceni` (above).

The subject info forms rest on the five real captures and three more read on
2026-12-21: `typZkousky` is `Zkouška` or `Zápočet`; `maZapocetPredZk` is `ANO` or `NE`;
`formaZkousky` is `Kombinovaná` or null; `vyukaZS`, `vyukaLS`, `maVyuku` are `A`/`N`;
`nazevStupniceZkZp` is `1|2|3|4` or `S|N` and `nazevStupniceZppZk` `S|N` or null; names
come as a quoted list (`'A', 'B'`); the texts are plain text with `\r\n`, no HTML seen;
`metodyHodnotici` and `ziskaneZpusobilosti` hold ZČU's QRAM placeholder; without `rok` the
service answers for the current year. Other names in `typZkousky` (a graded credit) and
HTML in the texts are assumed possible and handled, not seen.

## Still assumed

Not seen in the real answers, so the reader handles them as assumed:

- `zacatekPrihlasovani` with a value: null on every real term, so its form is the
  deadlines' form by assumption;
- `platnost` other than `A` marks a cancelled term: no term the student was registered
  for had been cancelled;
- `nekonaSe` with a note that says the action does not take place (`Nekoná se`), or as a
  bare flag: only `Koná se` was seen;
- a wrong password gets a `401` like the invalid ticket: a browser login records no wrong
  password, so `wrong-password-…` is still synthesized;
- in the grades: a credit not granted is `N`; a graded exam result is `1` to `4` on
  `1|2|3|4` (no exam on that scale had been graded); `stavAbsolvovani` has a third value
  `N` (not completed);
- everything about semester works, since the student had none: the group totals
  (`skupOpravaPocetBodu`, `skupOpravaSplnenyPodminky[Boolean]`, `hodnMinBoduAbs`); the
  date-times (`date-time` in the schema) as `{"value": "d.m.yyyy H:mm"}`, a zoned ISO string
  or epoch milliseconds, all three of which the reader takes and the fixture mixes; the
  student's topic in `mojeVybraneTema`, the evaluation in `odevLastHodnoceni` for a topic
  and `hodnoceniBloku` for a block without topics; state codes like `ODEVZDANO` (the schema
  gives no enum).

The JSON files are listed in `.prettierignore`: they stay as captured.
