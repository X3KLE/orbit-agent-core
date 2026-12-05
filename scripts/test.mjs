// Runs every test/*.test.mjs. Node 20's test runner does not expand globs, so list the files here.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const files = fs.readdirSync('test').filter((f) => f.endsWith('.test.mjs')).map((f) => path.join('test', f))
const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...files, ...process.argv.slice(2)], { stdio: 'inherit' })
process.exit(r.status ?? 1)
