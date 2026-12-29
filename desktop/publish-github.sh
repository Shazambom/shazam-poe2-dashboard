#!/bin/bash
# Release lifecycle for a desktop release — event-driven, no polling.
#
# Updates come from GitHub Releases (electron-updater `github` provider). Both Windows (x64) and
# macOS (arm64) build in parallel in GitHub Actions (release-desktop-win.yml), started by this
# script, and upload directly into the same DRAFT release inside GitHub's datacenter:
#   1. runs the local test/lint/audit gate, EE2 sync, and regression diff,
#   2. pushes main, creates/retargets the DRAFT release, starts CI (`workflow_dispatch` — NO tag
#      is pushed; publishing creates it) and waits for both platforms via `gh run watch`,
#   3. if `--local-mac` was passed (fallback when macOS runners are unavailable), builds Mac locally
#      and overlaps the Mac upload with Windows CI,
#   4. GOES LIVE in one step: the release stays a DRAFT (invisible to every client, never "Latest")
#      until both platforms' files are verified present; only then is it published, re-checked
#      through the public URLs, and re-drafted automatically if that check fails.
#      All upload/verify/publish logic is scripts/release-assets.mjs.
#
# Usage: cd desktop && ./publish-github.sh [--local-mac | --no-build]
set -euo pipefail
cd "$(dirname "$0")"
REPO="Shazambom/shazam-poe2-dashboard"
MODE="${1:-ci}"
case "$MODE" in
  ci | --local-mac | --no-build) ;;
  *)
    echo "FATAL: unknown option '$MODE' (expected none, --local-mac, or --no-build)"
    exit 2
    ;;
esac

# Releases are cut from main: CI builds main's head and the published tag lands on it.
[ "$(git branch --show-current)" = "main" ] || {
  echo "FATAL: releases are cut from main (on '$(git branch --show-current)')"
  exit 1
}
VER=$(node -p "require('./package.json').version")

# TEST GATE — runs before anything remote or generated (EE2 sync, commit, push, CI trigger, upload).
# A red test aborts the release here; GitHub Actions never sees it (owner directive: tests gate the
# deploy scripts, not CI).
../ops/run-tests.sh

# EE2 QUERY PORT SYNC — refresh desktop/src/vendor/ee2-query from EE2's latest release tag, snapshot
# GGG's trade data, regenerate the goldens with EE2's own code (docs/trading-workspace-roadmap.md §8).
# Network is required to release anyway; a failing sync restores the vendored tree to HEAD and aborts
# so the next run's test gate does not fail on partial files. If the sync changes files, re-run the
# test gate before committing so a broken vendor update never gets committed or pushed.
REGEX=../frontend/src/data/regex
SYNCED=(src/vendor/ee2-query test/goldens/ee2-query "$REGEX")
abort_sync() {
  # From HEAD, not the index: an earlier run may have staged a sync (`git add -A`) before its gate failed.
  git checkout HEAD -- "${SYNCED[@]}"
  git clean -fdq -- "${SYNCED[@]}"
  echo "FATAL: $*"
  exit 1
}
node scripts/sync-ee2.mjs ${EE2_TAG:+--tag "$EE2_TAG"} \
  || abort_sync "EE2 query port sync failed; restored src/vendor/ee2-query and test/goldens/ee2-query to HEAD"
# The Regex tab's tables are built from that GGG snapshot and pinned to its hash
# (frontend/test/regex-data.test.mjs). GGG adding trade entries moves only the hash (PoE2 1.0 launch
# day: every few minutes), so the release rebuilds and carries it. A snapshot that changes the tables
# changes what players see: that is a reviewed change, so stop and restore.
if ! (cd ../frontend && node scripts/sync-regex-data.mjs) \
  || ! git diff --quiet HEAD -- "$REGEX" ":(exclude)$REGEX/MANIFEST.json"; then
  abort_sync "GGG's new trade stats change the Regex tables; restored the sync. Review them:" \
    "cd frontend && node scripts/sync-regex-data.mjs, read the waystone/tablet diff, commit, re-run"
fi
git add -A src/vendor/ee2-query test/goldens/ee2-query "$REGEX/MANIFEST.json"
if ! git diff --cached --quiet; then
  ../ops/run-tests.sh
  git commit -q -m "chore(ee2-query): sync vendored EE2 port for $VER" -m "Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
fi

# REGRESSION GATE (owner, 2026-09-30) — also before anything remote. The last stable version and this
# code run on the same snapshot of the owner's data; every difference in what users see (prices, busiest
# markets, price cards, Market, Hold, exchange-only loops, the Arbitrage pool, Convert) must be accepted
# for THIS version in ops/regression-accept.txt, or the release stops. Fails closed without the data.
# 0.3.8-beta.1/2 passed every test and moved 17 prices by up to 4300%; this is what would have caught it.
python3 ../ops/regression-diff.py --version "$VER" --accept ../ops/regression-accept.txt \
  || {
    echo "FATAL: regression diff: an unaccepted difference (or no data to compare); not publishing $VER"
    exit 1
  }
# Stable tags are `desktop-v<ver>`; BETA tags are the bare semver `<ver>` (e.g. 0.2.54-beta.1).
# Why: electron-updater's GitHub provider parses the TAG as semver on the prerelease/channel path
# (`if (!semver.valid(hrefTag)) continue`), and the `desktop-v` prefix makes every tag invalid →
# "No published versions on GitHub". A bare-semver tag is parseable, so beta clients find it. Stable
# keeps `desktop-v*` because that path resolves via /releases/latest (literal tag match, no semver).
case "$VER" in *-beta*) TAG="$VER" ;; *) TAG="desktop-v${VER}" ;; esac

# T0 gate (owner directive 2026-09-25): a full-sync fallback reported on the beta channel is a hard
# blocker for stable. ops/t0-check.sh reads shazam's beta telemetry log for this version's beta line
# and fails closed. Betas themselves are not gated: they are how the blockers get found.
case "$VER" in *-beta*) ;; *) ../ops/t0-check.sh "$VER" || {
  echo "FATAL: T0 blocker on the beta line of $VER (or the check could not run); not shipping stable"
  exit 1
} ;; esac
# A stable release is announced in Discord #releases once live: its patch notes must exist and fit the owner's
# format now, before anything is pushed (docs/release-notes/<x.y.z>.md, docs/release-notes/STYLE.md).
case "$VER" in *-beta*) ;; *) python3 ../ops/release_notes.py check "$VER" || {
  echo "FATAL: no good release notes for $VER (docs/release-notes/$VER.md); not shipping stable"
  exit 1
} ;; esac
# ...committed exactly as they will be announced (the release commit carries them)...
case "$VER" in *-beta*) ;; *) { (cd .. && git ls-files --error-unmatch "docs/release-notes/$VER.md" > /dev/null 2>&1 && git diff --quiet HEAD -- "docs/release-notes/$VER.md"); } || {
  echo "FATAL: commit docs/release-notes/$VER.md first (the release carries the notes it announces)"
  exit 1
} ;; esac
# ...and accepted by shazam's own feedback bot, so it is deployed with these rules (else: ./ops/deploy-web.sh bot).
case "$VER" in *-beta*) ;; *) ../ops/announce.sh check "desktop-v$VER" || {
  echo "FATAL: shazam's feedback bot can't announce $VER; not shipping stable"
  exit 1
} ;; esac

# The commit this release is cut from. main goes up first (CI checks this sha out, and the workflow
# file itself is read from main); the TAG IS NOT PUSHED — GitHub's releases.atom lists bare tags, so
# a tag pushed up front makes every beta client chase a manifest that isn't public yet. Publishing
# the draft (the last step) creates the tag, so tag + release + files appear together.
git push origin main
SHA=$(git rev-parse main)

# Create the release as a DRAFT targeting that commit. Idempotent (re-runs reuse/retarget it).
node scripts/release-assets.mjs ensure-draft "$TAG" "$SHA"

# Channel manifests each platform uploads last (presence = that platform's half is complete).
case "$VER" in
  *-beta*)
    WIN_YML="beta.yml"
    MAC_YML="beta-mac.yml"
    ;;
  *)
    WIN_YML="latest.yml"
    MAC_YML="latest-mac.yml"
    ;;
esac

HAS_WIN=0
HAS_MAC=0
if node scripts/release-assets.mjs has "$TAG" "$WIN_YML"; then HAS_WIN=1; fi
if node scripts/release-assets.mjs has "$TAG" "$MAC_YML"; then HAS_MAC=1; fi

# Start CI (builds Windows + Mac ARM64 in parallel) unless the draft already has what CI builds.
RID=""
NEED_CI=0
if [ "$HAS_WIN" = 1 ] && { [ "$HAS_MAC" = 1 ] || [ "$MODE" = "--local-mac" ]; }; then
  echo "CI files already in the draft — not rebuilding"
else
  NEED_CI=1
  # Before dispatching, adopt an unfinished CI build already running for this tag AND this commit
  # (e.g. a previous run whose `gh workflow run` exited non-zero after GitHub accepted it), so a re-run
  # never starts a second build writing into the same draft release. A build of an older commit is not
  # adopted: it would ship old binaries beside new ones. The workflow's per-tag concurrency group runs
  # the new dispatch after it instead of beside it.
  RID=$(gh run list --repo "$REPO" --workflow=release-desktop-win.yml --event workflow_dispatch --limit 20 \
    --json databaseId,displayTitle,status,headSha \
    -q "map(select(.displayTitle==\"Windows build $TAG\" and .status!=\"completed\" and .headSha==\"$SHA\")) | .[0].databaseId // empty")
  if [ -n "$RID" ]; then
    echo "adopting in-progress CI run $RID for $TAG"
  else
    # `gh workflow run` prints the new run's URL; its id is the last path segment.
    DISPATCH_OUT=$(gh workflow run release-desktop-win.yml --repo "$REPO" --ref main -f tag="$TAG" -f sha="$SHA")
    if [[ "$DISPATCH_OUT" =~ actions/runs/([0-9]+) ]]; then
      RID="${BASH_REMATCH[1]}"
    fi
  fi
fi

FILES=(
  "release/Arbiter-${VER}-arm64.dmg"
  "release/Arbiter-${VER}-arm64.dmg.blockmap"
  "release/Arbiter-${VER}-arm64-mac.zip"
  "release/Arbiter-${VER}-arm64-mac.zip.blockmap"
  "release/${MAC_YML}"
)

verify_local_mac_artifacts() {
  # Preflight: never publish a seedless local build. Confirm the seed the app bundled exists and
  # is a valid gzip, with its version sidecar (the backend reads the sidecar to decide re-seeding).
  local seed="market-seed/market-seed.sqlite.gz"
  if ! { [ -f "$seed" ] && gzip -t "$seed" 2> /dev/null; }; then
    echo "FATAL: $seed missing or corrupt — run ./fetch-seed.sh"
    exit 1
  fi
  [ -f "$seed.version" ] || {
    echo "FATAL: $seed.version sidecar missing — re-run ./fetch-seed.sh"
    exit 1
  }
  echo "seed OK: v$(cat "$seed.version") ($(du -h "$seed" | cut -f1))"
  local f
  for f in "${FILES[@]}"; do
    [ -f "$f" ] || {
      echo "missing $f — run 'npm run dist:mac' first (or drop --no-build)"
      exit 1
    }
  done
}

# Optional local Mac fallback (`--local-mac`): build locally and start uploading Mac assets in the
# background right away so the upload overlaps Windows CI instead of waiting for it.
LOCAL_UP_PID=""
if [ "$MODE" = "--local-mac" ]; then
  ./fetch-seed.sh
  npm run dist:mac
  case "$VER" in
    *-beta*)
      if [ -f release/latest-mac.yml ]; then
        mv -f release/latest-mac.yml release/beta-mac.yml
      fi
      ;;
    *) ;;
  esac
  verify_local_mac_artifacts
  node scripts/release-assets.mjs upload "$TAG" "${FILES[@]}" &
  LOCAL_UP_PID=$!
fi

if [ "$NEED_CI" = 1 ]; then
  # Fallback if gh printed no URL: the newest unfinished run named after this tag and built from this
  # commit (an older commit's build for the tag may still be running). (No timestamp filter — this
  # Mac's clock was 4 min ahead of GitHub's and "created after T0" matched nothing.)
  [ -n "$RID" ] || echo "locating Windows CI run for $TAG ..."
  for _ in $(seq 1 30); do
    [ -n "$RID" ] && break
    if ! RID=$(gh run list --repo "$REPO" --workflow=release-desktop-win.yml --event workflow_dispatch --limit 20 \
      --json databaseId,displayTitle,status,headSha \
      -q "map(select(.displayTitle==\"Windows build $TAG\" and .status!=\"completed\" and .headSha==\"$SHA\")) | .[0].databaseId // empty"); then
      echo "gh run list failed while locating Windows CI run; retrying..." >&2
      RID=""
    fi
    [ -n "$RID" ] || sleep 4
  done
  [ -n "$RID" ] || {
    echo "no Windows CI run found for $TAG — did the dispatch fail?"
    exit 1
  }

  # Event-driven wait: streams status, blocks until both CI jobs finish, exits nonzero if either failed.
  echo "watching Windows CI run $RID (blocks until it finishes) ..."
  gh run watch "$RID" --repo "$REPO" --exit-status --interval 10
fi

# Never publish a seedless CI build (0.3.12-beta.2 did): the run that built the draft's files must
# show fetch-seed.sh's check. On a re-run that reused those files, find that run by its title. The
# log is saved before it is searched: piping straight into grep -q fails under pipefail on a match.
[ -n "$RID" ] || RID=$(gh run list --repo "$REPO" --workflow=release-desktop-win.yml --limit 20 \
  --json databaseId,displayTitle,conclusion \
  -q "map(select(.displayTitle==\"Windows build $TAG\" and .conclusion==\"success\")) | .[0].databaseId // empty")
[ -n "$RID" ] || {
  echo "FATAL: no successful Windows CI run found for $TAG to check its market snapshot"
  exit 1
}
CILOG=$(mktemp)
gh run view "$RID" --repo "$REPO" --log > "$CILOG"
grep -q 'seed ready (' "$CILOG" \
  || {
    echo "FATAL: CI run $RID bundled no checked market snapshot (no 'seed ready' in its log)"
    exit 1
  }
echo "Windows CI run $RID bundled a checked market snapshot"

# Wait for overlapping local Mac upload if `--local-mac` ran; otherwise check whether CI already
# uploaded Mac assets into the draft (default mode), falling back to local upload only if absent.
if [ -n "$LOCAL_UP_PID" ]; then
  wait "$LOCAL_UP_PID"
elif node scripts/release-assets.mjs has "$TAG" "$MAC_YML"; then
  echo "Mac files already in the draft — skipping local upload"
else
  verify_local_mac_artifacts
  node scripts/release-assets.mjs upload "$TAG" "${FILES[@]}"
fi

node scripts/release-assets.mjs publish "$TAG"
# Publishing created the tag on GitHub; bring it home and confirm it points at what we built.
git fetch -q origin "refs/tags/$TAG:refs/tags/$TAG"
[ "$(git rev-parse "$TAG^{commit}")" = "$SHA" ] || {
  echo "WARNING: tag $TAG is not at $SHA"
  exit 1
}
echo "release $TAG is live on both platforms"

# A STABLE release resolves the bug reports its commits fix ("Fixes-Report: <id>"): the bot replies in
# each thread with its fixed "ships in the next update" text. A beta never does — beta is development
# only (owner, 2026-10-03). A failure here never fails the release that is already live.
case "$VER" in *-beta*) ;; *) ../ops/bugs.sh resolve-shipped "$TAG" \
  || echo "WARNING: could not resolve the shipped bug reports; run ops/bugs.sh resolve-shipped $TAG" ;; esac

# A STABLE release is announced in Discord #releases, tagging @notifier, with its patch notes and installers
# (owner, 2026-10-04: "should only fire after confirmed released"; announce.sh confirms it is live again).
# A failure here never fails the release that is already live.
case "$VER" in *-beta*) ;; *) ../ops/announce.sh "$TAG" \
  || echo "WARNING: the release announcement was not sent; run ops/announce.sh $TAG" ;; esac

# Every local release left its .dmg and .zip in release/ (160 versions filled the disk). When this
# version was built locally, drop old Mac installers now that it is live.
if [ -f "release/Arbiter-${VER}-arm64.dmg" ]; then
  if ! ./prune-release.sh "$VER"; then
    echo "WARNING: could not remove old Mac installers; run desktop/prune-release.sh $VER"
  fi
fi
