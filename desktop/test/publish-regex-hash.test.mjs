// Stubbed shell-level test for the Regex tables after the EE2 sync in desktop/publish-github.sh.
// The Regex tab's tables are built from GGG's trade stats and pinned to that snapshot's hash
// (frontend/test/regex-data.test.mjs). GGG adding trade entries (PoE2 1.0 launch day: every few
// minutes) moves only the hash; the release carries it. A new snapshot that changes the tables
// changes what players see: the release stops for a reviewed change and restores the tree.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('../..', import.meta.url).pathname
const VER = '0.3.99-beta.1'

function publishAfterSync({ tablesChange }) {
  const dir = mkdtempSync(join(tmpdir(), 'pub-regex-hash-'))
  const repo = join(dir, 'repo')
  const bin = join(dir, 'bin')
  const trade = join(repo, 'desktop/src/vendor/ee2-query/data/trade')
  const regex = join(repo, 'frontend/src/data/regex')
  for (const d of [trade, regex, join(repo, 'desktop/test/goldens/ee2-query'), join(repo, 'ops'), bin]) mkdirSync(d, { recursive: true })
  writeFileSync(join(repo, 'desktop/package.json'), JSON.stringify({ version: VER }) + '\n')
  cpSync(join(ROOT, 'desktop/publish-github.sh'), join(repo, 'desktop/publish-github.sh'))
  writeFileSync(join(trade, 'stats.json'), '{"stats":1}\n')
  writeFileSync(join(regex, 'waystone.json'), '{"rows":"w1"}\n')
  writeFileSync(join(regex, 'tablet.json'), '{"rows":"t1"}\n')
  writeFileSync(join(regex, 'MANIFEST.json'), '{"sourceSha256":"one"}\n')
  writeFileSync(join(repo, 'desktop/test/goldens/ee2-query/sample.json'), '{"ok":true}\n')
  writeFileSync(join(repo, 'ops/run-tests.sh'), '#!/bin/bash\nexit 0\n')
  chmodSync(join(repo, 'ops/run-tests.sh'), 0o755)

  const git = (args) => execFileSync('git', args, {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' },
    encoding: 'utf8',
  })
  git(['init', '-q', '-b', 'main'])
  git(['add', '.'])
  git(['commit', '-q', '-m', 'init'])

  // node: the version probe, a sync that brings a newer GGG snapshot, and the Regex rebuild against it.
  writeFileSync(join(bin, 'node'), `#!/bin/bash
if [ "$1" = "-p" ]; then echo "${VER}"; exit 0; fi
if [ "$1" = "scripts/sync-ee2.mjs" ]; then echo '{"stats":2}' > src/vendor/ee2-query/data/trade/stats.json; exit 0; fi
if [ "$1" = "scripts/sync-regex-data.mjs" ]; then
  echo '{"sourceSha256":"two"}' > src/data/regex/MANIFEST.json
  ${tablesChange ? `echo '{"rows":"w2"}' > src/data/regex/waystone.json` : ''}
  exit 0
fi
exit 0
`)
  chmodSync(join(bin, 'node'), 0o755)
  // The regression gate is the next step: stop there so nothing past the sync runs.
  writeFileSync(join(bin, 'python3'), '#!/bin/bash\necho "regression gate reached"\nexit 1\n')
  chmodSync(join(bin, 'python3'), 0o755)

  const res = spawnSync('bash', [join(repo, 'desktop/publish-github.sh'), '--no-build'], {
    cwd: join(repo, 'desktop'),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  })
  return { res, git, regex, trade, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('a new GGG snapshot that leaves the Regex tables identical carries the new hash in the sync commit', (t) => {
  const { res, git, cleanup } = publishAfterSync({ tablesChange: false })
  t.after(cleanup)
  const out = res.stdout + res.stderr
  assert.match(out, /regression gate reached/, `the release must continue past the sync:\n${out}`)
  const committed = git(['show', '--name-only', '--format=', 'HEAD']).split('\n').filter(Boolean).sort()
  assert.deepEqual(committed, ['desktop/src/vendor/ee2-query/data/trade/stats.json', 'frontend/src/data/regex/MANIFEST.json'])
  assert.equal(git(['status', '--porcelain']).trim(), '', 'nothing left over after the sync commit')
})

test('a new GGG snapshot that changes the Regex tables stops the release and restores the tree', (t) => {
  const { res, git, regex, trade, cleanup } = publishAfterSync({ tablesChange: true })
  t.after(cleanup)
  const out = res.stdout + res.stderr
  assert.notEqual(res.status, 0)
  assert.match(out, /FATAL: .*Regex/, out)
  assert.doesNotMatch(out, /regression gate reached/, 'nothing past the sync may run')
  assert.equal(git(['log', '--oneline']).trim().split('\n').length, 1, 'nothing committed')
  assert.equal(git(['status', '--porcelain']).trim(), '', 'vendored data and Regex tables restored to HEAD')
  assert.equal(readFileSync(join(regex, 'waystone.json'), 'utf8'), '{"rows":"w1"}\n')
  assert.equal(readFileSync(join(trade, 'stats.json'), 'utf8'), '{"stats":1}\n')
})
