#!/usr/bin/env bash
# 失敗はすべて exit 2 で返す。exit 1 などは hook の故障として扱われ、Claude が直さずに止まるため
set -u

cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0

session_id=$(jq -r '.session_id // "unknown"' 2>/dev/null || echo unknown)
tries_file="${TMPDIR:-/tmp}/masutaka-feed-stop-hook.${session_id}"
max_tries=3

# コミット済みの変更は見ない。CI が確かめるうえ、会話だけのターンでも毎回 lint と test を待つことになるため
changed=$(git status --porcelain --untracked-files=all -- \
  '*.ts' '*.js' '*.mjs' '*.json' '*Makefile' 'mise.toml' 'mise.lock')
if [ -z "$changed" ]; then
  rm -f "$tries_file"
  exit 0
fi

if log=$( { make lint && make test; } 2>&1 ); then
  rm -f "$tries_file"
  exit 0
fi

tries=$(( $(cat "$tries_file" 2>/dev/null || echo 0) + 1 ))
if [ "$tries" -gt "$max_tries" ]; then
  rm -f "$tries_file"
  echo "{\"systemMessage\": \"make lint か make test が ${max_tries} 回続けて失敗したため、Stop hook での確認をやめました\"}"
  exit 0
fi
echo "$tries" > "$tries_file"

{
  printf '%s\n' "$log" | tail -n 80
  echo "make lint か make test が失敗しました（${tries}/${max_tries} 回目）"
} >&2
exit 2
