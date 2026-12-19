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
| `predmety-getPredmetyByStudent.json` | synthesized from `WSPredmetStudentaListBean` |
| `rozvrhy-getRozvrhByStudent.json` | synthesized from `WSRozvrhBean`: two weekly actions and one dated, cancelled exam |
| `znamky-getZnamkyByStudent.json` | synthesized from `WSHromadnaZnamkaListBean`: a granted credit with the exam still open, a graded credit not yet entered, and a credit plus a graded exam with points |
| `podporaVyuky-getStavSP.json` | synthesized from `SPShowPageInfo`: a project block with a chosen topic (submitted, waiting for evaluation), a report block without topics whose hand-in opens at an epoch-millisecond instant, and an evaluated assignment with points |
| `wrong-password-help-getStagUserListForActualUserV2.json` | synthesized: assumed equal to the anonymous `401` |
| `captured/` | empty until someone runs `scripts/capture-fixtures.mjs` with a student login (`../../README.md`) |

The schema is IS/STAG's own: `https://stag-ws.zcu.cz/ws/services/rest2/openapi.json` (and
`?_wadl`). It fixes field names and types but not the value forms, so the synthesized
files use what the real anonymous capture shows (dates as `{"value": "d.m.yyyy"}`) and
what other IS/STAG clients document (times as `"09:00"` or `{"value": "10:05"}`,
date-times as `"d.m.yyyy H:mm"`). The facts that rest on these assumptions:

- the value forms of `datum`, `casOd`, `zacatekPrihlasovani`, the deadlines, and of the
  timetable's `hodinaSkutOd`, `datumOd`, `datumDo`;
- `platnost` other than `"A"` marks a cancelled term;
- `zapsan`, `lzeZapsatOdepsat`, `frontaZapsan` are JSON booleans (the reader also takes
  `"A"`/`"N"`);
- `nekonaSe` non-empty and not `"N"` marks a timetable action that does not take place;
- the role list carries `aktivni`, and a student's `userName` is what `stagUser` takes;
- `datumOd`/`datumDo` accept `d.m.yyyy`;
- a wrong password gets the same `401` as no login;
- in the grades, `zppzk_*` is the credit (zápočet) and `zk_*` the exam, as in IS/STAG's
  own bulk grade upload and other public clients; `zppzk_hodnoceni` is `Z` for a granted
  credit; `zk_body` is a number as a string; `stavAbsolvovani` is `S` or `N`;
- the date-times of the semester works (`date-time` in the schema) come as
  `{"value": "d.m.yyyy H:mm"}`, a zoned ISO string or epoch milliseconds: the reader takes
  all three, and the fixture mixes them;
- in the semester works, the student's topic is `mojeVybraneTema`, the evaluation is
  `odevLastHodnoceni` for a topic and `hodnoceniBloku` for a block without topics, and
  the state codes look like `ODEVZDANO` (the schema gives no enum).

The JSON files are listed in `.prettierignore`: they stay as captured.
