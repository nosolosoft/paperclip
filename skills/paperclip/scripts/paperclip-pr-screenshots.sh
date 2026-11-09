#!/usr/bin/env bash
# Attach screenshots to a GitHub PR without gists, browser uploads, or commits on
# the PR branch.
#
# Images are stored on a parentless assets branch (default: paperclip-pr-assets)
# that never merges into the base branch. A PR comment then embeds them through
# commit-pinned github.com URLs, which render for anyone with repo read access
# (private repos included). Needs only the `repo` scope that agents already use
# to open PRs.
#
# Usage:
#   paperclip-pr-screenshots.sh --repo owner/name --pr 120 [--caption "text"] \
#     [--branch paperclip-pr-assets] shot-390x844.png shot-1440x900.png
#
# Prints the URL of the created PR comment on success.
set -euo pipefail

usage() {
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

repo="" pr="" caption="" branch="paperclip-pr-assets"
files=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo="${2:-}"; shift 2 ;;
    --pr) pr="${2:-}"; shift 2 ;;
    --caption) caption="${2:-}"; shift 2 ;;
    --branch) branch="${2:-}"; shift 2 ;;
    -h|--help) usage ;;
    --) shift; files+=("$@"); break ;;
    -*) echo "unknown option: $1" >&2; usage ;;
    *) files+=("$1"); shift ;;
  esac
done

[ -n "$repo" ] && [ -n "$pr" ] && [ "${#files[@]}" -gt 0 ] || usage
[[ "$pr" =~ ^[0-9]+$ ]] || { echo "--pr must be a number" >&2; exit 2; }
for bin in gh jq base64; do
  command -v "$bin" >/dev/null || { echo "missing dependency: $bin" >&2; exit 1; }
done

max_bytes=$((10 * 1024 * 1024))
for f in "${files[@]}"; do
  [ -f "$f" ] || { echo "not a file: $f" >&2; exit 1; }
  case "${f,,}" in
    *.png|*.jpg|*.jpeg|*.gif|*.webp) ;;
    *) echo "unsupported image type: $f (png/jpg/gif/webp)" >&2; exit 1 ;;
  esac
  size=$(stat -c %s "$f")
  [ "$size" -le "$max_bytes" ] || { echo "image larger than 10 MiB: $f" >&2; exit 1; }
done

head_sha=$(gh pr view "$pr" --repo "$repo" --json headRefOid -q .headRefOid)
short_sha=${head_sha:0:7}

# Create the parentless assets branch once. It shares no history with the base
# branch, so it can never be merged by accident and triggers no PR CI.
if ! gh api "repos/$repo/git/ref/heads/$branch" >/dev/null 2>&1; then
  readme=$'Screenshots attached to pull requests by Paperclip agents.\nNever merge this branch.\n'
  blob=$(gh api -X POST "repos/$repo/git/blobs" -f content="$readme" -f encoding=utf-8 -q .sha)
  tree=$(jq -n --arg sha "$blob" '{tree:[{path:"README.md",mode:"100644",type:"blob",sha:$sha}]}' \
    | gh api -X POST "repos/$repo/git/trees" --input - -q .sha)
  commit=$(jq -n --arg tree "$tree" '{message:"Init Paperclip PR assets branch",tree:$tree,parents:[]}' \
    | gh api -X POST "repos/$repo/git/commits" --input - -q .sha)
  gh api -X POST "repos/$repo/git/refs" -f ref="refs/heads/$branch" -f sha="$commit" >/dev/null \
    || gh api "repos/$repo/git/ref/heads/$branch" >/dev/null  # lost a creation race: fine
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

body="$tmp/body.md"
{
  if [ -n "$caption" ]; then printf '%s\n\n' "$caption"; fi
  printf 'Screenshots for head `%s`.\n\n' "$short_sha"
} >"$body"

for f in "${files[@]}"; do
  name=$(basename "$f")
  path="pr-$pr/$short_sha/$name"
  payload="$tmp/payload.json"
  existing=$(gh api "repos/$repo/contents/$path?ref=$branch" -q .sha 2>/dev/null || true)
  base64 -w0 "$f" | jq -Rs \
    --arg msg "PR #$pr ($short_sha): $name" --arg branch "$branch" --arg sha "$existing" \
    '{message:$msg, branch:$branch, content:.} + (if $sha == "" then {} else {sha:$sha} end)' >"$payload"
  commit_sha=$(gh api -X PUT "repos/$repo/contents/$path" --input "$payload" -q .commit.sha)
  encoded_path=$(jq -rn --arg p "$path" '$p | split("/") | map(@uri) | join("/")')
  printf '**%s**\n\n![%s](https://github.com/%s/blob/%s/%s?raw=true)\n\n' \
    "$name" "$name" "$repo" "$commit_sha" "$encoded_path" >>"$body"
done

gh pr comment "$pr" --repo "$repo" --body-file "$body"
