#!/usr/bin/env bash
# Usage: rebase-onto.sh <old-tag> <new-tag> [branch]
# Rebase <branch> (default zen/main, must be checked out) from <old-tag> onto <new-tag>.
# Conflicts confined to the generated catalog files are resolved by regenerating them;
# any other conflict prints the conflicting files (also to $GITHUB_STEP_SUMMARY), aborts, exits 1.
# Needs installed dependencies (bun install) to regenerate.
set -euo pipefail
base="$1" next="$2" branch="${3:-zen/main}"
rules=packages/catalog/src/compat/rules.json
models=packages/catalog/src/models.json

fail() {
	git rebase --abort
	{
		echo "### Rebase conflict: $branch onto $next"
		echo "$1"
		echo '```'
		echo "$2"
		echo '```'
	} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
	exit 1
}

# Take the new base's copy, then rebuild it from the patch's KDL sources.
regenerate() {
	local files="$1" patch providers provider home
	patch="$(git log -1 --format='%h %s' REBASE_HEAD)"
	# shellcheck disable=SC2086
	git checkout --ours -- $files
	(cd packages/catalog && bun run gen:compat >/dev/null)
	if grep -qx "$models" <<<"$files"; then
		providers="$(git diff-tree --no-commit-id --name-only -r REBASE_HEAD -- packages/catalog/src/compat/rules/providers |
			sed -n 's|^packages/catalog/src/compat/rules/providers/\(.*\)\.kdl$|\1|p')"
		[ -n "$providers" ] || fail "$patch: models.json conflicts but the patch touches no provider KDL to regenerate from" "$models"
		for provider in $providers; do
			home="$(mktemp -d)"
			(cd packages/catalog && HOME="$home" PI_CODING_AGENT_DIR="$home/.omp/agent" bun scripts/generate-models.ts --provider "$provider" >/dev/null)
			rm -rf "$home"
		done
	fi
	# shellcheck disable=SC2086
	git add -- $files
	echo "Regenerated $(tr '\n' ' ' <<<"$files")for $patch" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

GIT_EDITOR=true git rebase --onto "$next" "$base" "$branch" || while :; do
	files="$(git diff --name-only --diff-filter=U)"
	[ -n "$files" ] || fail "rebase stopped without a content conflict" "$(git status --short)"
	other="$(grep -vxF -e "$rules" -e "$models" <<<"$files" || true)"
	[ -z "$other" ] || fail "$(git log -1 --format='%h %s' REBASE_HEAD)" "$files"
	regenerate "$files"
	GIT_EDITOR=true git rebase --continue && break
done

# A textual merge of rules.json can still drift from its KDL sources.
(cd packages/catalog && bun run gen:compat >/dev/null)
git diff --quiet -- "$rules" || {
	echo "### $rules drifted from its KDL sources after rebasing onto $next" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
	exit 1
}
