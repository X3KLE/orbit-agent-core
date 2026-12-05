// Scans everything this repository would publish (the npm tarball and the tracked sources) for
// personal data and secrets: home-folder paths, e-mail addresses, API keys and tokens, and any
// extra terms you pass in LEAK_TERMS (comma separated, e.g. your name or company). Keep those terms
// in your environment, not in this file, so the check itself never leaks them.
//
//   LEAK_TERMS="Jane Doe,acme-internal" npm run check:leaks
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const SKIP_DIRS = new Set(['node_modules', '.git'])
const SELF = path.join('scripts', 'check-leaks.mjs')

const patterns = [
  ['home folder path (Windows)', /[A-Za-z]:\\{1,2}Users\\{1,2}(?!(Public|Default|me|you|user|USERNAME|<[^>]+>)\\)[A-Za-z0-9._ -]+/],
  ['home folder path (macOS)', /\/Users\/(?!(Shared|me|you|user|runner|<[^>]+>)\/)[A-Za-z0-9._-]+\//],
  ['home folder path (Linux)', /\/home\/(?!(me|you|user|runner|node|<[^>]+>)\/)[A-Za-z0-9._-]+\//],
  ['e-mail address', /[A-Za-z0-9._%+-]+@(?!(example\.(com|org|net)|users\.noreply\.github\.com|anthropic\.com)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
  ['Anthropic key', /sk-ant-[A-Za-z0-9_-]{16,}/],
  ['OpenAI-style key', /\bsk-(proj-)?[A-Za-z0-9]{20,}/],
  ['OpenRouter key', /sk-or-v1-[a-f0-9]{20,}/],
  ['GitHub token', /\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['bearer token', /Bearer\s+[A-Za-z0-9._-]{30,}/]
]
const terms = (process.env.LEAK_TERMS || '')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean)
for (const t of terms) patterns.push([`private term "${t.slice(0, 2)}…"`, new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')])

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

// What npm would publish (needs a build), plus every source file in the repo.
let packed = []
try {
  const json = execSync('npm pack --dry-run --json --ignore-scripts', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  packed = JSON.parse(json)[0].files.map((f) => path.join(root, f.path))
} catch (e) {
  console.warn('npm pack --dry-run failed; scanning the working tree only.', e.message)
}
const files = [...new Set([...walk(root), ...packed])].filter((f) => path.relative(root, f) !== SELF)

const findings = []
for (const f of files) {
  let text
  try {
    const buf = fs.readFileSync(f)
    if (buf.includes(0)) continue
    text = buf.toString('utf8')
  } catch {
    continue
  }
  const lines = text.split('\n')
  lines.forEach((line, i) => {
    for (const [what, re] of patterns) if (re.test(line)) findings.push(`${path.relative(root, f)}:${i + 1}: ${what}`)
  })
  for (const [what, re] of patterns) if (re.test(path.relative(root, f))) findings.push(`${path.relative(root, f)}: ${what} in the file name`)
}

console.log(`Scanned ${files.length} files (${packed.length} in the npm package)${terms.length ? ` for ${terms.length} private term(s) and` : ' for'} ${patterns.length - terms.length} secret/PII patterns.`)
if (findings.length) {
  console.error(`\n${findings.length} possible leak(s):\n` + findings.map((f) => '  ' + f).join('\n'))
  process.exit(1)
}
console.log('No leaks found.')
