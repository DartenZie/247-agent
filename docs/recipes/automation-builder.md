# Build automations from chat

You ask the chat assistant for a new automation in your own words. An agent writes the
tasks file in a copy of your configuration, the daemon shows you in the chat exactly what
the change does, and nothing changes until you tap **Apply**. Only the agent calls a model
after your request; comparing, asking, applying and reloading are plain code.

The files ship with every release in `share/examples/automation-builder/` (in a checkout,
`docs/examples/automation-builder/`), laid out like `/etc/247-agent`:

| File | What it is |
|---|---|
| `tasks.d/assistant.yaml` | the chat assistant: it may publish one event type, `automation.requested`, and start nothing |
| `tasks.d/automation-builder.yaml` | the four tasks below |
| `prompts/automation-assistant.md` | what the assistant tells you, and how it writes a request |
| `prompts/automation-builder.md` | the agent's rules |
| `schemas/automation-result.json` | the agent's `RESULT.json`: `done`, or `blocked` with what it needs |
| `scripts/automation-builder.mjs` | the review: compares, builds the question, applies or drops the commit |
| `connectors.d/builder.yaml` | the agent program, in a sandbox that sees only the configuration's git history |
| `agent.yaml` | only there so that `oa validate` checks the example as it ships |

The builder is off until you copy these files into your configuration.

## What you need

- `/etc/247-agent` as a git repository on branch `main`, with an `agent.yaml` that names
  its files with relative paths (`tasks: tasks.d`), as the installer writes it. The
  secrets file of the `file` backend, if you use one, listed in `.gitignore`.
- The [chat connector](../connectors/chat.md) with `emit_sent: true` in its `config`, and
  a [chat task](../tasks/chat.md). The builder posts to the chat that the connector is
  configured for.
- An [agent program](../connectors/agents.md) that runs in a
  [bubblewrap sandbox](../operations/production.md#sandboxing-needs-bubblewrap):
  `connectors.d/builder.yaml` is Claude Code over ACP.
- `providers:` with an `anthropic` entry, and the secret `anthropic_api_key`.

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
    action:
      kind: agent
      connector: builder
      model: claude-sonnet-5
      effort: medium
      max_tool_calls: 40
      budget: { max_usd: 1.00 }
      workspace: { kind: git-worktree, repo: /etc/247-agent/.git, branch: main }
      tools: [read, edit, delete, move, search, think, execute]
      bash_allow: ["git status"]
      system_file: prompts/automation-builder.md
      prompt: |
        Change the configuration in your working directory as the request below asks.

        <request>
        ${event.payload.request}
        </request>
      result: { path: RESULT.json, schema: schemas/automation-result.json }
      post:
        - shell: [oa, diff, ".", "."]
        - shell: [git, add, --all, --, ".", ":(exclude)RESULT.json"]
        - shell: [git, commit, --allow-empty, --message, "automation: proposed by run ${run.id}"]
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
    concurrency: 1
    timeout: 5m
    retry: { attempts: 3, backoff: fixed, base: 10s }
    action:
      kind: sequence
      steps:
        - kind: shell
          cwd: /etc/247-agent
          sandbox: none
          result: json_stdout
          cmd:
            - node
            - scripts/automation-builder.mjs
            - propose
            - --repo
            - /etc/247-agent
            - --branch
            - main
            - --run
            - ${event.payload.run_id}
            - --max-chars
            - "3500"
            - --protect
            - &protect tasks.d/automation-builder.yaml,connectors.d/builder.yaml,prompts/automation-builder.md,schemas/automation-result.json,scripts/automation-builder.mjs,.claude/skills/247-agent-tasks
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
        - kind: wait
          when: "steps[0].offer"
          for:
            type: chat.reply
            filter: "source == 'chat' && payload.message_id == ${steps[1].message_id} && payload.chat_id == ${steps[1].chat_id} && payload.ref == `null`"
          timeout: 24h
          on_timeout: succeed
        - kind: shell
          when: "steps[0].commit"
          cwd: /etc/247-agent
          sandbox: none
          result: json_stdout
          env: { OA_CORE_SOCKET: /run/247-agent/core.sock }
          cmd:
            - node
            - scripts/automation-builder.mjs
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
            - ${steps[2].payload.choice}
            - --protect
            - *protect
        - kind: connector
          when: "steps[0].offer"
          connector: chat
          op: send
          args:
            text: ${steps[3].message}
            reply_to: ${steps[1].message_id}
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
    trigger: { kind: event, type_any: [task.automation_build.failed, task.automation_review.failed] }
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

The shipped `tasks.d/automation-builder.yaml` holds the same tasks, with a comment on
each step.

## How it works

1. **You ask.** You write to the assistant, for example "back up /srv/photos to
   /backup every night at 3". It asks for what is missing, then publishes
   `automation.requested` with the whole request. That is the only thing it can do: its
   `events` list names that one type, and it has no `tasks` to start.
2. **The agent writes.** `automation_build` opens a git worktree of `/etc/247-agent` on a
   new branch `agent/<run_id>` under the agents' `work_dir`, and the agent edits the files
   there. Your request reaches it as data in its prompt, never on a command line. Its
   sandbox shows it the worktree and the repository's history, read-only; the live
   `/etc/247-agent`, the secrets, the database and the socket are out of reach, and the
   chat assistant's tools are not its tools. It reads the `247-agent-tasks` skill from
   the worktree (`.claude/skills/247-agent-tasks`).
3. **The gates check and commit.** When the agent writes `done`, the `post` gates run as
   the daemon: `oa diff . .` validates the worktree as a configuration, and the two git
   commands commit everything but `RESULT.json`. A gate that fails gives the agent a
   second attempt with the error in its prompt; a second failure fails the run, and
   `automation_failed` tells you. When the agent writes `blocked`, `automation_blocked`
   posts what it needs, and nothing is committed.
4. **The review compares.** `automation_review` takes the commit on `agent/<run_id>` and
   the commit it was made on, checks both out into temporary directories and runs
   `oa diff` on them. It never compares with the live directory, which may hold more than
   git does. It then appends the change line by line, as `git diff` shows it, so prompts,
   scripts and schemas are there in full and not only as "content changed".
5. **It decides whether it can ask.** A change is not offered, and the message says why,
   when it touches one of the builder's own files, adds a symbolic link, a submodule or a
   binary file, writes a path that `.gitignore` names, adds a line that looks like a
   literal key or password, makes a configuration `oa diff` finds invalid, or makes a
   question longer than 3500 characters. Nothing is ever shortened to fit.
6. **You decide.** The question names the full commit id and has two buttons, **Apply**
   and **Discard**. It is `tap_only`: a written answer does not count, and the assistant
   cannot answer it for you. The wait takes only the chat connector's reply to that very
   message.
7. **It applies exactly that commit.** On **Apply**, the script refuses when `main` is no
   longer at the commit the change was made on, or when `/etc/247-agent` has uncommitted
   or untracked files, and checks the rules of step 5 again. Then it fast-forwards `main`
   to the commit, runs `oa validate`, and runs `oa reload`. When the validation or the
   reload fails, it resets `main` to where it was, so the directory and the daemon stay
   as they were. On **Discard**, or when nobody taps within 24 hours, it moves
   `agent/<run_id>` back so that [retention](../operations/production.md) can remove
   the worktree. Either way it replies to the question with what happened.

Two requests never mix. Each run has its own branch and question, `automation_review`
applies one at a time, and the second **Apply** of two changes made on the same commit
finds `main` moved on and changes nothing; ask again for the second change.

A restart at any point repeats no message and asks no question twice: every message has
a `ref`, the open question survives as the waiting run, and applying the same commit
again is a no-op that reloads.

## What you see in the chat

A question looks like this:

```text
The automation builder proposes a configuration change (run run_01J…).
Commit: 5ed9bb01ec9f2d8d1e73fc7bb716553dc7d9824e
Made on: main at ac33eb31f4e3

What it changes, by oa diff:
1 widened, 0 changed, 0 narrowed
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

Apply merges exactly commit 5ed9bb01ec9f into main, checks it with oa validate and reloads the daemon. Discard drops it. The assistant cannot answer this question: tap a button.
```

Control characters and invisible formatting characters, such as a right-to-left mark,
appear as escapes like `\u{202e}`, so a line cannot pass for another. A file mode change
shows as `old mode` and `new mode` lines. Where `oa diff` masks a value that may be a
secret and says that the difference is in a masked value, the lines of the change show
it: the builder refuses a change whose added lines look like a key, a password or a URL
with a password, so what you see there is a `${secrets.<name>}` template or a plain
value.

| Message | What happened |
|---|---|
| `Applied commit … to main and reloaded the daemon (reloaded: …).` | `main` is at the commit and the daemon runs it. A change to `db`, `socket` or `secrets` adds that it waits for a restart |
| `Discarded: commit … was not applied.` | you tapped **Discard** |
| `Expired: nobody tapped Apply or Discard in time …` | 24 hours passed; a late tap changes nothing |
| `Not applied: … is at … now, not at …` | `main` moved since the agent started; ask again |
| `Not applied: … has … uncommitted or untracked files …` | commit or remove what is in `/etc/247-agent` by hand, then ask again |
| `Not applied: oa validate refused the configuration …` | `main` is back where it was; `oa validate /etc/247-agent/agent.yaml` on the server says why |
| `Not applied: the reload with commit … failed …` | `main` is back where it was and reloaded; the journal says why |
| `… is not offered: …` | step 5 refused the change, with the reason |
| `The automation builder could not write this change: …` | the agent needs more; answer the assistant with a complete request |
| `The automation builder's run … failed: …` | a run failed after its retries; `oa runs show <run_id>` on the server shows where |

A change too long for one question stays on its branch. Read it on the server and ask for
a smaller one, or merge it yourself after reading:

```sh
git -C /etc/247-agent diff main agent/<run_id>
```

## What `oa diff` cannot tell you

`oa diff` reports what each task may do: its triggers, the commands and connector
operations it runs, its sandbox, the secrets it names, what chat may start. It does not
know what a command, a script or a prompt does with that, whether a schedule is the one
you meant, or what an external program or website does. The lines of the change are
there so that you can read those yourself. The question is the control: **Apply** gives
the daemon whatever you approved, so read the `widened` lines and every command before
you tap. A new task cannot be started from chat unless the change says so, and the first
line about it says `chat cannot start it`.

## Enable it

Run these as root on the server.

1. Put `/etc/247-agent` in git, if it is not yet, with the secrets file left out. Never
   commit a secret: the agent reads the whole history.

   ```sh
   cd /etc/247-agent
   git init -b main --shared=group          # in an existing repository: git config core.sharedRepository group
   printf 'secrets.yaml\n' >> .gitignore    # the file backend's secrets file, if you use one
   ```

2. Copy the files of the example into the same places, and the skill into the
   repository, where the agent can read it. Then commit:

   ```sh
   ex=/opt/247-agent/share/examples
   install -m 640 -o root -g 247-agent $ex/automation-builder/tasks.d/*.yaml tasks.d/
   install -D -m 640 -o root -g 247-agent -t prompts $ex/automation-builder/prompts/*.md
   install -D -m 640 -o root -g 247-agent -t schemas $ex/automation-builder/schemas/automation-result.json
   install -D -m 640 -o root -g 247-agent -t scripts $ex/automation-builder/scripts/automation-builder.mjs
   install -m 640 -o root -g 247-agent $ex/automation-builder/connectors.d/builder.yaml connectors.d/
   mkdir -p .claude/skills && cp -R /opt/247-agent/share/skills/247-agent-tasks .claude/skills/
   git add --all && git commit -m "the automation builder"
   ```

   Replace your chat task with `tasks.d/assistant.yaml`, or give yours its
   `events: [automation.requested]` and the prompt's instructions, and point its `skills`
   at `.claude/skills/247-agent-tasks`. Add `emit_sent: true` to the chat connector's
   `config`. Commit that too.

3. Let the daemon's group write the repository. The installer gives the configuration to
   root and lets the `247-agent` group only read it, so that nothing running as the
   daemon can change what it runs. The builder needs exactly that, so open it on purpose,
   and tell git, which refuses a repository that another user owns, to trust this one for
   the daemon's user:

   ```sh
   chgrp -R 247-agent /etc/247-agent
   chmod -R g+w /etc/247-agent
   find /etc/247-agent -type d -exec chmod g+s {} +
   chmod 600 /etc/247-agent/secrets.yaml    # if you use the file backend: the daemon's own
   sudo -u 247-agent git config --global --add safe.directory /etc/247-agent
   sudo -u 247-agent git config --global --add safe.directory /etc/247-agent/.git
   ```

4. Add a drop-in (`systemctl edit 247-agent`). `ProtectSystem=strict` keeps `/etc`
   read-only for the service whatever the file modes say; `UMask=0007` keeps what the
   daemon writes writable by the group, also after an upgrade gives the files back to
   root:

   ```ini
   [Service]
   ReadWritePaths=/etc/247-agent
   UMask=0007
   ```

5. Restart, and check as the daemon's user:

   ```sh
   systemctl restart 247-agent
   sudo -u 247-agent git -C /etc/247-agent status    # "nothing to commit, working tree clean"
   oa validate /etc/247-agent/agent.yaml
   ```

> [!WARNING]
> From step 3 on, run git in `/etc/247-agent` only as the daemon's user
> (`sudo -u 247-agent git …`), never as root. Every process of that user can now write the
> repository's hooks and `.git/config`, which git runs for whoever calls it.

`oa validate` refuses `connectors.d/builder.yaml` when its sandbox cannot see the
repository, and the agent connector stays `down` without bubblewrap. Keep
`defaults.sandbox` at `none`, the default: the `post` gates run with it, and a sandboxed
gate cannot commit to `/etc/247-agent/.git`. A change you make by hand goes in as before:
commit it (as the daemon's user), then `oa reload`. The builder refuses to apply while
the directory holds uncommitted changes.

### What the daemon may then write

After step 4 every process that runs as the `247-agent` user can change
`/etc/247-agent` and its history: the daemon, every `shell` step without a sandbox, and
every connector. The next reload, by you or by the builder, runs what they wrote. That is
the price of the builder: give it only to a server whose tasks and connectors you trust
with the configuration. The agent itself is not among them, since its sandbox shows the
repository read-only. Without bubblewrap the agent program would run as the daemon's user
and could write the live files: the builder needs the sandbox.

To turn the builder off, remove its tasks file, its manifest and `events:
[automation.requested]` from the chat task, commit, and reload. To close the
configuration again, also undo steps 3 and 4: `chmod -R g-w /etc/247-agent`, remove the
drop-in, and `systemctl restart 247-agent`.

## What to change

- **The model and the budget** of the agent: `model`, `effort` and `budget` of
  `automation_build`. A request that needs more than 40 tool calls is too big for one
  change.
- **How long a question waits**: `timeout` of the wait step.
- **The question's size**: `--max-chars`. Telegram shows 4096 characters in one message;
  Matrix shows more, so a Matrix chat can take a larger value.
- **The branch**: `--branch` in both script calls and `branch` of the workspace.
- **Another configuration directory**: replace `/etc/247-agent` everywhere, the
  manifest's `ro_binds` included.
- **Another socket**: when `agent.yaml` sets `socket` to another path, put it in the
  settle step's `OA_CORE_SOCKET`, which `oa reload` uses.
