#!/usr/bin/env bash
# Lints what ESLint and Prettier do not read: the shell scripts with shellcheck, each as the
# shell its first line names, and the GitHub workflows with actionlint, which also passes
# every `run:` step to shellcheck. `npm run lint` runs it after ESLint and Prettier:
#
#   scripts/lint-shell.sh
#
# The scripts: scripts/*.sh, packaging/scripts/*.sh and the launchers in bin/. Each must
# start with `#!/bin/sh` (linted as POSIX sh) or `#!/usr/bin/env bash` (bash).
# A tool that is not on PATH is skipped with a note. OA_REQUIRE_LINT_TOOLS=1, which CI sets,
# fails instead. CI's versions are pinned in .github/workflows/ci.yml.
#
# Exit status: 0 clean (or a tool skipped); 1 a finding, a script with another first line,
# or a missing tool under OA_REQUIRE_LINT_TOOLS=1.
set -euo pipefail

cd "$(dirname "$0")/.."

status=0
missing() {
  if [ "${OA_REQUIRE_LINT_TOOLS:-}" = 1 ]; then
    echo "lint-shell: $1 is not on PATH (OA_REQUIRE_LINT_TOOLS=1)" >&2
    status=1
  else
    echo "lint-shell: $1 is not on PATH; $2 not linted (docs/internal/packaging.md, \"CI\")" >&2
  fi
}

sh_files=()
bash_files=()
for f in scripts/*.sh packaging/scripts/*.sh bin/*; do
  case $(head -n 1 "$f") in
    '#!/bin/sh') sh_files+=("$f") ;;
    '#!/usr/bin/env bash') bash_files+=("$f") ;;
    *)
      echo "lint-shell: $f: the first line is neither #!/bin/sh nor #!/usr/bin/env bash" >&2
      status=1
      ;;
  esac
done

if command -v shellcheck > /dev/null; then
  echo "shellcheck $(shellcheck --version | sed -n 's/^version: //p'): ${#sh_files[@]} sh and ${#bash_files[@]} bash scripts"
  if [ ${#sh_files[@]} -gt 0 ]; then shellcheck -s sh "${sh_files[@]}" || status=1; fi
  if [ ${#bash_files[@]} -gt 0 ]; then shellcheck -s bash "${bash_files[@]}" || status=1; fi
else
  missing shellcheck "the shell scripts and the workflows' run: steps are"
fi

if command -v actionlint > /dev/null; then
  echo "actionlint $(actionlint --version | head -n 1): .github/workflows"
  actionlint || status=1
else
  missing actionlint "the workflows are"
fi

exit $status
