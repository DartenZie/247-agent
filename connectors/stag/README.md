# IS/STAG connector

Reads a student's exam terms, enrolled subjects, timetable, grades and semester works,
and the public catalogue facts of any subject, from the IS/STAG REST web services (ZČU and
other Czech universities): ops only, every one a GET, for the one student role picked at
start. How to log in, configure and use it, every op and field,
the poller keys: [`docs/connectors/stag.md`](../../docs/connectors/stag.md). Example
manifests: [`docs/examples/connectors.d/stag.yaml`](../../docs/examples/connectors.d/stag.yaml)
and the pollers [`stag-exam-terms.yaml`](../../docs/examples/connectors.d/stag-exam-terms.yaml),
[`stag-grades.yaml`](../../docs/examples/connectors.d/stag-grades.yaml) and
[`stag-semester-works.yaml`](../../docs/examples/connectors.d/stag-semester-works.yaml);
example tasks: [`examples/exam-terms-to-chat.yaml`](examples/exam-terms-to-chat.yaml),
[`examples/grades-to-chat.yaml`](examples/grades-to-chat.yaml) and
[`examples/semester-works-to-chat.yaml`](examples/semester-works-to-chat.yaml).

## Development

```
connectors/stag/
  src/config.ts      zod schema: base_url (REST root completed), username + password or ticket, os_cislo, lang, timeout; credential scrubbing
  src/api.ts         GET over fetch with Basic auth, outputFormat=JSON; StagError with the transient mark; 401/403 named, never a credential
  src/normalize.ts   IS/STAG beans → flat items, defensive about {value} wrappers, Czech dates, string numbers, A/N flags; the term, grade and semester-work keys; no local imports
  src/ops.ts         the student role from help/getStagUserListForActualUserV2, the seven ops, the current period (cached 6 h)
  src/tools.ts       the op definitions (zod inputs) over StagOps
  src/main.ts        runConnector: the identity call at start, then tools.ts
  scripts/capture-fixtures.mjs   records real responses with your login, anonymized (below)
  scripts/anonymize.mjs          the script's anonymizer: personal keys replaced by stand-ins, then learned names and numbers in every text
  test/fixtures/     response envelopes: real captures without personal data and synthesized ones; README.md says which is which
  test/fixtures/captured/        the capture script's output, git-ignored
```

`normalize.ts` imports nothing local, so `packages/core/test/fixtures/fake-stag.ts` runs
it from source and the fake returns the connector's exact shapes.
`packages/core/src/integration.stag.test.ts` drives the three example pollers and example
tasks through that fake on a real daemon.

`ops.test.ts` runs every op against a fake IS/STAG behind the injected `fetch`, serving
the envelopes in `test/fixtures/`: the identity and role choice, the request parameters
(`stagUser`, `osCislo`, `rok`, `semestr`, `rokVarianty`, `pracZkr`/`zkrPredm`,
`jenKdeMamPraci`, `datumOd`/`datumDo`, `lang`), the item shapes, which changes move a
term's, a grade's and a semester work's key, and every error: a wrong password and an expired
ticket (final, the cause named, no credential in any form), `403`, IS/STAG's `500` for a
missing parameter (final), `429`/`5xx`/refused connection/timeout (transient), a non-JSON
page. It also runs over `test/fixtures/captured/` when that holds files, checking only
that each real bean parses; a file the login method does not record (a wrong password,
after `--login` or with `STAG_TICKET`) skips its check. `normalize.test.ts` covers the
loose value forms; `tools.test.ts` checks the registered tools against the `ops` of the
example manifest. `anonymize.test.ts` runs the anonymizer over invented answers, and
`capture-fixtures.test.ts` runs the capture script against a fake IS/STAG on the loopback,
with a password and with a ticket, and checks that neither, nor any invented personal
value, reaches its output or its files.

There is no smoke rig: IS/STAG cannot run in a container, and a live run needs a student
login. The capture script below is the bridge to the real service.

```
npm run build
npx vitest run connectors/stag packages/core/src/integration.stag.test.ts
node packages/cli/dist/main.js validate docs/examples/connectors.d/stag*.yaml connectors/stag/examples/*.yaml
```

## Capturing real responses

The synthesized fixtures follow IS/STAG's published OpenAPI schema in the value forms a
real login showed, but only a real login shows what the university's installation returns.
The capture script calls every service the connector uses with your own login and writes
the answers, anonymized, to `test/fixtures/captured/`:

```
STAG_USERNAME=<your login> STAG_PASSWORD=<your password> \
  node connectors/stag/scripts/capture-fixtures.mjs
```

If IS/STAG refuses the password with Basic auth, log in through the browser instead; the
script prints an address to open and receives a short-lived ticket on a local port, which
it invalidates at the end:

```
node connectors/stag/scripts/capture-fixtures.mjs --login
```

`STAG_TICKET=<ticket>` uses a ticket you already have. `STAG_BASE_URL` points at another
university (default ZČU), `STAG_OS_CISLO` picks one of several studies, `--out <dir>`
writes elsewhere, and `--no-wrong-password` skips the one request it sends with a wrong
password to record the refusal.

It writes one file per call: the identity, the current period, the exam terms, the
subjects, the timetable by semester and by a date range (which checks the `d.m.yyyy` date
form the connector sends), the grades of every year, the semester works of the current
semester (all, and with `jenKdeMamPraci`), the public subject info of up to three
enrolled subjects (without the login, teachers' names replaced also inside the texts), a
missing parameter, and the refusals without a login, with an
invalid ticket and with a wrong password (a password login only). Names, e-mails,
personal numbers and user names are replaced everywhere, including inside other values;
ids of teachers (`ucitIdno`, `vsichniUciteleUcitIdno`, every `*UcitIdno` and `*_ucit_idno`,
also as lists), personal numbers and user names, including the staff login in a timetable
action's `owner`, get stable stand-ins, so one person keeps one stand-in across files;
titles (`titulPred`, `titulZa`, `titul`), links to a person's page (`url`) and a
teacher's office become placeholders; phone numbers, birth data and similar keys become
`<redacted>`; notes, contacts, team members and uploaded file names become placeholders.
The script prints only file names and HTTP statuses and never a password or a ticket.

The captures stay on your machine: `test/fixtures/captured/` is git-ignored but for its
`.gitkeep`. Anonymized or not, the student-specific answers are your academic record
(subjects, grades, timetable, registered terms), and the repository is public.
Anonymization of free text is best effort, too. Run the tests over them: the
`captured responses` block of `ops.test.ts` reads them. An answer that holds nothing
personal, such as a refusal or a public service, can join the committed fixtures: read it
in full, move it to `test/fixtures/` by hand, and list it in `test/fixtures/README.md`.
