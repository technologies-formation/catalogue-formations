import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import {
  importAudience, importPath, readBoundedText, reportFile, reportLimit, snapshotFile, snapshotLimit,
} from './catalogueImportTransport.mjs'

const repository = 'technologies-formation/catalogue-formations'
const repositoryId = '1332901882'
const workflow = `${repository}/.github/workflows/update-catalogue.yml`
const issuer = 'https://token.actions.githubusercontent.com'
const keys = createRemoteJWKSet(new URL('/.well-known/jwks', issuer))
const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const mainRef = 'refs/heads/main'
const trialRef = 'refs/heads/feat/catalogue-import-https'
const revision = process.env.CATALOGUE_IMPORT_RELEASE
const importerFiles = [
  'scripts/importOfficialCatalogue.mjs',
  'scripts/catalogueDiff.mjs',
  'src/data/officialCourseSamples.js',
]
const baselineFile = 'src/data/officialCatalogueSnapshot.json'
const jobRetentionMs = 15 * 60 * 1000
const importTimeoutMs = 8 * 60 * 1000
let job

async function requester(request) {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !/^Bearer [\w.-]{100,12000}$/.test(header)) return null
  const { payload } = await jwtVerify(header.slice(7), keys, {
    issuer,
    audience: importAudience,
    algorithms: ['RS256'],
    requiredClaims: ['exp', 'iat', 'nbf'],
    maxTokenAge: '5m',
    clockTolerance: '10s',
  })
  const { ref, workflow_ref, workflow_sha, event_name, run_id, run_attempt } = payload
  const trial = ref === trialRef && event_name === 'workflow_dispatch'
  const main = ref === mainRef && ['schedule', 'workflow_dispatch'].includes(event_name)
  if (payload.repository_id !== repositoryId || (!main && !trial)
    || workflow_ref !== `${workflow}@${ref}` || !/^[a-f0-9]{40}$/.test(workflow_sha)
    || !/^\d+$/.test(run_id) || !/^\d+$/.test(run_attempt)) return null
  return { sha: workflow_sha, key: `${ref}:${run_id}:${run_attempt}` }
}

async function sourceFile(sha, name, limit) {
  const response = await fetch(`https://raw.githubusercontent.com/${repository}/${sha}/${name}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  if (!response.ok) throw new Error('github-source-unavailable')
  return readBoundedText(response, limit)
}

async function collect(sha) {
  const directory = await mkdtemp(path.join(tmpdir(), 'a658-catalogue-'))
  try {
    await Promise.all(['scripts', 'src/data'].map((name) => mkdir(path.join(directory, name), { recursive: true })))
    await writeFile(path.join(directory, 'package.json'), '{"type":"module"}')
    const inputs = await Promise.all(
      importerFiles.map(async (name) => {
        const [deployed, expected] = await Promise.all([
          readFile(path.join(root, name), 'utf8'),
          sourceFile(sha, name, 1024 * 1024),
        ])
        if (deployed !== expected) throw new Error('importer-update-required')
        return name
      }),
    )
    const baseline = await sourceFile(sha, baselineFile, snapshotLimit)
    await writeFile(path.join(directory, baselineFile), baseline)
    await Promise.all(inputs.map((name) => copyFile(path.join(root, name), path.join(directory, name))))
    await run(process.execPath, ['scripts/importOfficialCatalogue.mjs'], {
      cwd: directory,
      env: { TZ: 'Europe/Zurich' },
      timeout: importTimeoutMs,
      maxBuffer: 1024 * 1024,
    }).catch(() => { throw new Error('catalogue-collection-failed') })
    const [snapshot, report] = await Promise.all(
      [snapshotFile, reportFile].map((name) => readFile(path.join(directory, 'reports', name))),
    )
    if (snapshot.length > snapshotLimit || report.length > reportLimit) throw new Error('catalogue-too-large')
    return { snapshot, report }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function respond(response, status, value, type = 'application/json; charset=utf-8') {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
  response.writeHead(status, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

async function handle(request, response) {
  if (request.method === 'GET' && request.url === '/health') {
    return respond(response, 200, { ok: true, service: 'catalogue-import', release: revision })
  }
  const routes = [importPath, `${importPath}/snapshot`, `${importPath}/report`]
  const route = routes.indexOf(request.url)
  const start = request.method === 'POST' && route === 0
  if (!start && (request.method !== 'GET' || route < 0)) return respond(response, 404, { error: 'not-found' })
  const identity = await requester(request).catch(() => null)
  if (!identity) return respond(response, 401, { error: 'unauthorized' })

  if (job?.expiresAt < Date.now()) job = undefined
  if (start && job?.key !== identity.key) {
    if (job?.state === 'working') return respond(response, 409, { error: 'import-in-progress' })
    const current = { key: identity.key, state: 'working' }
    job = current
    void collect(identity.sha).then((files) => {
      Object.assign(current, { state: 'ready', files, expiresAt: Date.now() + jobRetentionMs })
    }).catch((error) => {
      console.error('Échec de la collecte catalogue', error.message)
      const knownErrors = ['github-source-unavailable', 'importer-update-required', 'catalogue-collection-failed', 'catalogue-too-large']
      Object.assign(current, {
        state: 'failed',
        error: knownErrors.includes(error.message) ? error.message : 'import-failed',
        expiresAt: Date.now() + jobRetentionMs,
      })
    })
  }
  if (job?.key !== identity.key) return respond(response, 404, { error: 'job-not-found' })
  if (job.state === 'failed') return respond(response, 502, { error: job.error })
  if (job.state === 'working') return respond(response, 202, { state: job.state })
  if (route === 1) return respond(response, 200, job.files.snapshot)
  if (route === 2) return respond(response, 200, job.files.report, 'text/markdown; charset=utf-8')
  return respond(response, 200, { state: job.state })
}

createServer((request, response) => {
  void handle(request, response).catch(() => respond(response, 500, { error: 'internal-error' }))
}).listen(Number(process.env.PORT || 3000), '0.0.0.0')
