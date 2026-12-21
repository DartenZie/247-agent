# Build automations from chat

You ask the chat assistant for a new automation in your own words. An agent writes the
tasks file in a copy of your configuration, the daemon shows you in the chat exactly what
the change does, and nothing changes until you answer **Apply**. Only the agent calls a
model after your request; checking, comparing, asking, applying and reloading are plain
code.

The files ship with every release in `share/examples/automation-builder/` (in a checkout,
`docs/examples/automation-builder/`), laid out like `/etc/247-agent`:

| File | What it is |
|---|---|
| `tasks.d/assistant.yaml` | the chat assistant: it may publish one event type, `automation.requested`, and start nothing |
| `tasks.d/automation-builder.yaml` | the four tasks below |
| `prompts/automation-assistant.md` | what the assistant tells you, and how it writes a request |
| `prompts/automation-builder.md` | the agent's rules |
| `schemas/automation-result.json` | the agent's `RESULT.json`: `done`, or `blocked` with what it needs |
| `scripts/automation-builder.mjs` | the checks: the gate, the review, the apply |
| `connectors.d/builder.yaml` | the agent program, in a sandbox that sees only the configuration's git history, without its shell and web tools |
| `agent.yaml` | only there so that `oa validate` checks the example as it ships |

The builder is off until you copy these files into your configuration.

## What you need

- A server installed from the package or the installer, with the
  [chat assistant](../tasks/chat.md) working.
- The [chat connector](../connectors/chat.md) with `emit_sent: true` and `approvers` in
  its `config`. The builder posts to the chat that the connector is configured for.
- An [agent program](../connectors/agents.md) that runs in a
  [bubblewrap sandbox](../operations/production.md#sandboxing-needs-bubblewrap):
  `connectors.d/builder.yaml` is Claude Code over ACP, with the secret
  `anthropic_api_key`.
- `git` and `sudo` on the server.

## The tasks

```yaml
tasks:
  - name: automation_build
    description: Writes the configuration change that a chat request describes, in a worktree of the configuration repository, and commits it there.
    trigger:
      kind: event
      type: automation.requested
      filter: "type(payload.request) == 'string' && length(payload.request) > `0`"
    concurrency: 1
    timeout: 20m
    retry: { attempts: 2, backoff: fixed, base: 10s }   # the second attempt sees the gate's error
    action:
      kind: agent
      connector: builder
      model: claude-sonnet-5
      effort: medium
      max_tool_calls: 40
      budget: { max_usd: 1.00 }
      workspace: { kind: git-worktree, repo: /etc/247-agent/.git, branch: main }
      tools: [read, edit, delete, move, search, think]   # no commands: the gates check and commit
      system_file: prompts/automation-builder.md
      prompt: |
        Change the configuration in your working directory as the request below asks.

        <request>
        ${event.payload.request}
        </request>
      result: { path: RESULT.json }
      output_schema: schemas/automation-result.json
      post:
        - cmd: [git, add, --all, --, ".", ":(exclude)RESULT.json"]
        # The live copy of the script, never the worktree's, which the agent can write. It
        # checks the index against the paths and rules below, and runs `oa diff` on a
        # checkout outside the agents' work directory. `oa validate` would follow a path
        # the agent wrote and print what it read there.
        - cmd:
            - node
            - /etc/247-agent/scripts/automation-builder.mjs
            - check
            - --repo
            - /etc/247-agent
            - --allow                 # the only directories a change may touch
            - &allow tasks.d,connectors.d,prompts,schemas,scripts
            - --protect               # the builder's own files, changed by hand only
            - &protect tasks.d/automation-builder.yaml,connectors.d/builder.yaml,prompts/automation-builder.md,schemas/automation-result.json,scripts/automation-builder.mjs
        # The message names the run, never the request: what a person wrote stays out of
        # every command line.
        - cmd: [git, commit, --allow-empty, --message, "automation: proposed by run ${run.id}"]
          env:
            GIT_AUTHOR_NAME: 247-agent
            GIT_AUTHOR_EMAIL: 247-agent@localhost
            GIT_COMMITTER_NAME: 247-agent
            GIT_COMMITTER_EMAIL: 247-agent@localhost
    emit:
      - type: automation.proposed
        when: "result.status == 'done'"
        payload: { run_id: "${run.id}" }
      - type: automation.blocked
        when: "result.status == 'blocked'"
        payload:
          summary: ${result.summary}
          needs: "${join('; ', result.missing || `[]`)}"

  - name: automation_review
    description: Shows the automation builder's change as oa diff and git diff compute it, asks Apply or Discard, and applies only the commit it showed.
    trigger: { kind: event, type: automation.proposed, filter: "source == 'task:automation_build'" }
    concurrency: 1                    # one apply at a time
    timeout: 5m                       # per attempt; the time the question waits does not count
    retry: { attempts: 3, backoff: fixed, base: 10s }
    action:
      kind: sequence
      steps:
        # 0. Compare and decide whether the change can be offered. Read-only; its result
        #    holds the commit, the commit it was made on, the question and, for a change
        #    longer than one question, the whole change as a message of its own.
        - kind: shell
          cwd: /etc/247-agent
          sandbox: none
          result: json_stdout
          cmd:
            - node
            - /etc/247-agent/scripts/automation-builder.mjs
            - propose
            - --repo
            - /etc/247-agent
            - --branch
            - main
            - --run
            - ${event.payload.run_id}
            - --max-chars
            - "3500"                  # one question, whole: one Telegram message
            - --max-total
            - "12000"                 # a longer change: posted first, split into messages
            - --allow
            - *allow
            - --protect
            - *protect
        # 1. A change too long for one question: all of it, which the connector splits.
        #    It returns once every part is posted; if it cannot, no question is asked.
        - kind: connector
          when: "steps[0].offer && steps[0].change"
          connector: chat
          op: send
          args:
            text: ${steps[0].change}
            ref: "automation:${run.id}:change"
            correlation_id: ${event.correlation_id}
        # 2. The question: the commit, two buttons. Only a person answers it.
        - kind: connector
          when: "steps[0].offer"
          connector: chat
          op: ask
          args:
            text: ${steps[0].question}
            options: [Apply, Discard]
            tap_only: true
            ref: "automation:${run.id}:question"
            correlation_id: ${event.correlation_id}
        # 3. The answer to this very question, from the chat connector, tapped or written as
        #    a reply by the person; never one the assistant recorded (`ref` is set then).
        - kind: wait
          when: "steps[0].offer"
          for:
            type: chat.reply
            filter: "source == 'chat' && payload.message_id == ${steps[2].message_id} && payload.chat_id == ${steps[2].chat_id} && payload.ref == `null`"
          timeout: 24h
          on_timeout: succeed
        # 4. Apply exactly steps[0].commit, or drop it. Refuses when main moved on or the
        #    directory has uncommitted changes, and puts main back when `oa validate` or
        #    the reload fails.
        - kind: shell
          when: "steps[0].commit"
          cwd: /etc/247-agent
          sandbox: none
          result: json_stdout
          env: { OA_CORE_SOCKET: /run/247-agent/core.sock }   # the daemon's `socket`, for oa reload
          cmd:
            - node
            - /etc/247-agent/scripts/automation-builder.mjs
            - settle
            - --repo
            - /etc/247-agent
            - --branch
            - main
            - --run
            - ${event.payload.run_id}
            - --outcome
            - ${steps[0].outcome}
            - --base
            - ${steps[0].base}
            - --commit
            - ${steps[0].commit}
            - --choice
            - ${steps[3].payload.choice}
            - --allow
            - *allow
            - --protect
            - *protect
        # 5. What happened, as a reply to the question, or why there was no question.
        - kind: connector
          when: "steps[0].offer"
          connector: chat
          op: send
          args:
            text: ${steps[4].message}
            reply_to: ${steps[2].message_id}
            ref: "automation:${run.id}:outcome"
            correlation_id: ${event.correlation_id}
        - kind: connector
          when: "steps[0].offer == `false`"
          connector: chat
          op: send
          args:
            text: ${steps[0].message}
            ref: "automation:${run.id}:outcome"
            correlation_id: ${event.correlation_id}

  - name: automation_blocked
    description: Tells the chat what the automation builder needs before it can write a change.
    trigger: { kind: event, type: automation.blocked }
    retry: { attempts: 3, backoff: fixed, base: 10s }
    action:
      kind: connector
      connector: chat
      op: send
      args:
        text: "The automation builder could not write this change: ${event.payload.summary}\nIt needs: ${event.payload.needs}"
        ref: "automation:${run.id}"
        correlation_id: ${event.correlation_id}

  - name: automation_failed
    description: Tells the chat when a run of the automation builder failed.
    trigger: { kind: event, type: [task.automation_build.failed, task.automation_review.failed] }
    retry: { attempts: 3, backoff: fixed, base: 10s }
    action:
      kind: connector
      connector: chat
      op: send
      args:
        text: "The automation builder's run ${event.payload.run_id} (${event.payload.task}) failed: ${event.payload.error}\n${event.payload.task == 'automation_build' && 'No change was proposed.' || 'oa runs show on the server tells which step it reached.'}"
        ref: "automation:${run.id}"
        correlation_id: ${event.correlation_id}
```

## How it works

1. **You ask.** You write to the assistant, for example "back up /srv/photos to
   /backup every night at 3". It asks for what is missing, then publishes
   `automation.requested` with the whole request. That is the only thing it can do: its
   `events` list names that one type, and it has no `tasks` to start.
2. **The agent writes.** `automation_build` opens a git worktree of `/etc/247-agent` on a
   new branch `agent/<run_id>` under the agents' `work_dir`, and the agent edits the files
   there. It runs no commands: its task grants no `execute`, and the manifest's
   [`session.without`](../connectors/agents.md#tools-a-task-does-not-grant) takes Claude
   Code's shell and web tools away from the session, so not even a read-only `ls` can end
   the run. Your request reaches it as data in its prompt, never on a command line. Its sandbox shows it the worktree and the repository's history,
   read-only; the live `/etc/247-agent`, the secrets, the database and the socket are out
   of reach, and the chat assistant's tools are not its tools. It reads the
   `247-agent-tasks` skill from the worktree (`.claude/skills/247-agent-tasks`).
3. **The gates check and commit.** When the agent writes `done`, the `post` gates run as
   the daemon: `git add`; then the live copy of the script, never the worktree's, which
   the agent could change, checks what would be committed by the rules of step 5 and
   runs `oa diff` on a checkout of it; then `git commit` commits everything but
   `RESULT.json`. A gate that fails gives the agent a second attempt with the problem in
   its prompt. A second failure fails the run, and `automation_failed` tells you. When
   the agent writes `blocked`, `automation_blocked` posts what it needs, and nothing is
   committed.
4. **The review compares.** `automation_review` takes the commit on `agent/<run_id>` and
   the commit it was made on, checks both out into temporary directories and runs
   `oa diff` on them. It never compares with the live directory. It then appends the
   change line by line, as `git diff` shows it, so prompts, scripts and schemas are there
   in full and not only as "content changed".
5. **It decides whether it can show the change.** A change is not offered, and the
   message says why, when it:
   - touches a path outside `tasks.d/`, `connectors.d/`, `prompts/`, `schemas/` and
     `scripts/`, a path with a part that starts with a dot, or one of the builder's own
     files: its tasks file, manifest, prompt, schema and script. `agent.yaml`,
     `.gitignore`, `.claude/` and every other such file are changed by hand;
   - adds a symbolic link, a submodule, or a file that is not UTF-8 text;
   - writes a path that `.gitignore` names;
   - adds a line that looks like a literal key, token or password;
   - holds a file that git would write differently from what its lines show, because a
     git attribute or filter converts it on checkout;
   - makes a configuration that `oa diff` finds invalid;
   - takes more than 12000 characters.

   The rules are about paths, not about what a change does. A new task that listens to
   `automation.proposed`, or a change to the chat task's lists, is offered like any other
   change, shown in full: whether it may run is your decision.
6. **You decide.** A change that fits into 3500 characters comes as one question. A
   longer one comes first as messages of its own, split where the chat needs it, then a
   short question that names the commit and the counts by `oa diff` and says that the
   messages above are the whole change. If the chat cannot post all of them, no question
   is asked. The question has two buttons, **Apply** and **Discard**. A tap answers it,
   and so does a person's own reply to it that names an option; the assistant cannot
   answer it for anyone. Set the chat connector's
   [`approvers`](../connectors/chat.md#restrict-who-can-answer), above all in a group:
   whoever may answer decides what runs on the server.
7. **It applies exactly that commit.** On **Apply**, the script refuses when `main` is no
   longer at the commit the change was made on, or when `/etc/247-agent` has uncommitted
   or untracked files, and checks the rules of step 5 again. Then it fast-forwards `main`
   to the commit, refusing to overwrite a file that git ignores, runs `oa validate`, and
   runs `oa reload`. When the validation or the reload fails, it puts `main` back where
   it was, so the directory and the daemon stay as they were. It replies to the question
   with what happened and moves `agent/<run_id>` back to where it started, so that
   [retention](../reference/agent-yaml.md#budgets-batches-retention) can remove the
   worktree; the message keeps the commit id.

Two requests never mix. Each run has its own branch and question, `automation_review`
applies one at a time, and the second **Apply** of two changes made on the same commit
finds `main` moved on and changes nothing; ask again for the second change.

A restart at any point repeats no message and asks no question twice: every message has
a `ref`, and the open question survives as the waiting run. An apply that a restart cut
off after the merge is finished by its retry, which checks and reloads. A person's edit
is never overwritten: the retry, too, refuses while the directory holds one.

## What you see in the chat

A question looks like this:

```text
The automation builder proposes a configuration change (run run_01J…).
Commit: 5ed9bb01ec9f2d8d1e73fc7bb716553dc7d9824e
Made on: main at ac33eb31f4e3

What it changes, by oa diff:
2 widened, 0 changed, 0 narrowed
widened   chat task "assistant": the read tools now show "photos"
widened   task "photos": added: trigger cron "0 3 * * *"; runs shell commands without a sandbox; runs "rsync -a /srv/photos /backup"; chat cannot start it; in full: {"action":{"cmd":["rsync","-a","/srv/photos","/backup"],"kind":"shell","result":"text_stdout"},"concurrency":1,"description":"Backs up photos.","name":"photos","trigger":{"kind":"cron","missed":"skip","overlap":"skip","schedule":"0 3 * * *"}}

The change, line by line:
diff --git a/tasks.d/photos.yaml b/tasks.d/photos.yaml
new file mode 100644
@@ -0,0 +1,5 @@
+tasks:
+  - name: photos
+    description: Backs up photos.
+    trigger: { kind: cron, schedule: "0 3 * * *" }
+    action: { kind: shell, cmd: [rsync, -a, /srv/photos, /backup] }

Apply merges exactly commit 5ed9bb01ec9f into main, checks it with oa validate and reloads the daemon. Discard drops it. Tap a button or reply with Apply or Discard; the assistant cannot answer this question.
```

Characters that would display as nothing or as something else, such as control
characters, a no-break space or a right-to-left mark, appear as escapes like `\u{202e}`,
so a line cannot pass for another. A file mode change shows as `old mode` and `new mode`
lines. Where `oa diff` masks a value that may be a secret and says that the difference
is in a masked value, the lines of the change show it: the builder refuses a change
whose added lines look like a key, a password or a URL with a password, so what you see
there is a `${secrets.<name>}` template or a plain value.

| Message | What happened |
|---|---|
| `Applied commit … to main and reloaded the daemon (reloaded: …).` | `main` is at the commit and the daemon runs it. A change to `db`, `socket` or `secrets` adds that it waits for a restart |
| `Discarded: commit … was not applied.` | someone answered **Discard** |
| `Expired: nobody answered Apply or Discard in time …` | 24 hours passed; a late answer changes nothing |
| `Not applied: … is at … now, not at …` | `main` moved since the agent started; ask again |
| `Not applied: … has … uncommitted or untracked files …` | commit or remove what is in `/etc/247-agent` by hand, then ask again |
| `main holds commit … already, but …` | an apply was cut off after the merge and the directory was edited since; nothing was reset. Commit or remove the edit, then `oa validate` and `oa reload` |
| `Not applied: git refused to fast-forward …` | the merge would have overwritten a file that git ignores; nothing changed |
| `Not applied: oa validate refused the configuration …` | `main` is back where it was; `oa validate /etc/247-agent/agent.yaml` on the server says why |
| `Not applied: the reload with commit … failed …` | `main` is back where it was and reloaded; the journal says why |
| `… is not offered: …` | step 5 refused the change, with the reason |
| `The automation builder could not write this change: …` | the agent needs more; answer the assistant with a complete request |
| `The automation builder's run … failed: …` | a run failed after its retries; `oa runs show <run_id>` on the server shows where |

A change too long for the chat stays on its branch. The message says how to read it on
the server; ask for a smaller change, or merge it yourself after reading:

```sh
sudo -u 247-agent -H git -C /etc/247-agent diff main agent/<run_id>
```

## What `oa diff` cannot tell you

`oa diff` reports what each task may do: its triggers, the commands and connector
operations it runs, its sandbox, the secrets it names, what chat may start. It does not
know what a command, a script or a prompt does with that, whether a schedule is the one
you meant, or what an external program or website does. The lines of the change are
there so that you can read those yourself. The answer is the control: **Apply** gives
the daemon whatever you approved, so read the `widened` lines and every command before
you answer. A new task cannot be started from chat unless the change says so, and the
first line about it says `chat cannot start it`.

The comparison covers what git holds. `oa reload` loads the whole live directory, so a
file that git ignores, such as a tasks file you keep out of the repository, is loaded
too, and the question does not show it.

## Enable it

Run these as root on the server, in this order.

1. Copy the files of the example into the same places, and the skill into the
   configuration directory, where the agent can read it:

   ```sh
   cd /etc/247-agent
   ex=/opt/247-agent/share/examples/automation-builder
   install -m 640 -o root -g 247-agent $ex/tasks.d/*.yaml tasks.d/
   install -m 640 -o root -g 247-agent $ex/connectors.d/builder.yaml connectors.d/
   install -d -m 750 -o root -g 247-agent prompts schemas scripts .claude .claude/skills
   install -m 640 -o root -g 247-agent $ex/prompts/*.md prompts/
   install -m 640 -o root -g 247-agent $ex/schemas/*.json schemas/
   install -m 640 -o root -g 247-agent $ex/scripts/*.mjs scripts/
   cp -R /opt/247-agent/share/skills/247-agent-tasks .claude/skills/
   ```

   `tasks.d/assistant.yaml` is a chat task: use it in place of yours, or give yours its
   `events: [automation.requested]` and the prompt's instructions, and point its `skills`
   at `.claude/skills/247-agent-tasks`. Add `emit_sent: true` and your user id in
   `approvers` to the chat connector's `config`.

2. Let the daemon's group write the configuration. The installer gives it to root and
   lets the `247-agent` group only read it, so that nothing running as the daemon can
   change what it runs. The builder needs exactly that, so open it on purpose. An upgrade
   with the installer script sets the modes of `/etc/247-agent`, `tasks.d` and
   `connectors.d` back, and an upgrade of the package gives the files the daemon wrote
   back to root, so **run this block again after every upgrade**:

   ```sh
   chgrp -R 247-agent /etc/247-agent
   chmod -R g+w /etc/247-agent
   find /etc/247-agent -type d -exec chmod g+s {} +
   [ ! -e /etc/247-agent/secrets.yaml ] || chmod 600 /etc/247-agent/secrets.yaml   # the file backend's: the daemon's own
   ```

3. Add a drop-in (`systemctl edit 247-agent`). `ProtectSystem=strict` keeps `/etc`
   read-only for the service whatever the file modes say, and `UMask=0007` creates what
   the daemon writes writable by the group:

   ```ini
   [Service]
   ReadWritePaths=/etc/247-agent
   UMask=0007
   ```

4. Make `/etc/247-agent` a git repository, as the daemon's user. Git refuses a
   repository that another user owns, so tell it to trust this one, and give that user a
   name for the commits you make by hand. Keep the secrets file out, and never commit a
   secret: the agent reads the whole history.

   ```sh
   u() { sudo -u 247-agent -H "$@"; }
   u git config --global --add safe.directory /etc/247-agent
   u git config --global --add safe.directory /etc/247-agent/.git
   u git config --global user.name "Server admin"
   u git config --global user.email admin@localhost
   u git -C /etc/247-agent init -q -b main --shared=group   # an existing repository: git config core.sharedRepository group
   u sh -c 'printf "secrets.yaml\n" >> /etc/247-agent/.gitignore'   # the file backend's secrets file, if you use one
   u git -C /etc/247-agent add --all
   u git -C /etc/247-agent commit -q -m "the configuration, with the automation builder"
   ```

5. Restart, and check:

   ```sh
   systemctl restart 247-agent
   sudo -u 247-agent -H git -C /etc/247-agent status --short   # prints nothing
   oa validate /etc/247-agent/agent.yaml
   ```

> [!WARNING]
> From now on, run git in `/etc/247-agent` only as the daemon's user
> (`sudo -u 247-agent -H git …`), never as root. Every process of that user can write the
> repository's hooks and `.git/config`, which git runs for whoever calls it.

`oa validate` refuses `connectors.d/builder.yaml` when its sandbox cannot see the
repository, and the agent connector stays `down` without bubblewrap. Keep
`defaults.sandbox` at `none`, the default: the `post` gates run with it, and a sandboxed
gate cannot commit to `/etc/247-agent/.git`. Keep credentials out of `.git/config` too,
such as a remote URL with a token: the agent's sandbox shows it the whole `.git`
directory. A change you make by hand goes in as before: commit it as the daemon's user,
then `oa reload`. The builder refuses to apply while the directory holds uncommitted
changes.

### What the daemon may then write

After step 3 every process that runs as the `247-agent` user can change
`/etc/247-agent` and its history: the daemon, every `shell` step without a sandbox, and
every connector. The next reload, by you or by the builder, runs what they wrote. That is
the price of the builder: give it only to a server whose tasks and connectors you trust
with the configuration. The agent itself is not among them, since its sandbox shows the
repository read-only. Without bubblewrap the agent program would run as the daemon's user
and could write the live files: the builder needs the sandbox.

To turn the builder off, remove its tasks file, its manifest and `events:
[automation.requested]` from the chat task, commit, and reload. To close the
configuration again, also undo steps 2 and 3. Files the daemon wrote belong to its user,
so give them back to root:

```sh
chown -R root:247-agent /etc/247-agent
chmod -R g-w /etc/247-agent
find /etc/247-agent -type d -exec chmod g-s {} +
[ ! -e /etc/247-agent/secrets.yaml ] || chown 247-agent /etc/247-agent/secrets.yaml
systemctl edit 247-agent      # take out the ReadWritePaths= and UMask= lines of step 3
systemctl restart 247-agent
```

## What to change

- **The model and the budget** of the agent: `model`, `effort` and `budget` of
  `automation_build`. A request that needs more than 40 tool calls is too big for one
  change.
- **How long a question waits**: `timeout` of the wait step.
- **The sizes**: `--max-chars` for one question (Telegram shows 4096 characters in one
  message; Matrix shows more) and `--max-total` for a change posted in several messages.
- **What a change may touch**: `--allow` and `--protect`, anchored once in the gate and
  used again by the review.
- **The branch**: `--branch` in the review's two script calls and `branch` of the
  workspace.
- **Another configuration directory**: replace `/etc/247-agent` everywhere, the
  manifest's `ro_binds` included.
- **Another socket**: when `agent.yaml` sets `socket` to another path, put it in the
  settle step's `OA_CORE_SOCKET`, which `oa reload` uses.
