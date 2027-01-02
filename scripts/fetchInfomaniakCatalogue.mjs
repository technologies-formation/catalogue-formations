import { mkdir, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import {
  importAudience, readBoundedText, reportFile, reportLimit, snapshotFile, snapshotLimit,
} from './catalogueImportTransport.mjs'

async function getIdentityToken() {
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL)
  url.searchParams.set('audience', importAudience)
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw new Error(`Jeton GitHub Actions indisponible (HTTP ${response.status})`)
  const { value } = JSON.parse(await readBoundedText(response, 16000))
  if (typeof value !== 'string' || value.length === 0) throw new Error('Jeton GitHub Actions absent')
  return value
}

async function request(method, suffix = '', timeoutMs = 15000) {
  const token = await getIdentityToken()
  const response = await fetch(importAudience + suffix, {
    method,
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const { error } = JSON.parse(await readBoundedText(response, 4096)).catch(() => ({}))
    const reason = typeof error === 'string' && /^[a-z-]+$/.test(error) ? ` : ${error}` : ''
    throw new Error(`Import Infomaniak en échec (HTTP ${response.status})${reason}`)
  }
  return response
}

await (await request('POST')).body?.cancel()
console.log('Collecte du catalogue lancée sur Infomaniak.')
const deadline = Date.now() + 10 * 60 * 1000
let complete = false
while (Date.now() < deadline) {
  const status = await request('GET')
  await status.body?.cancel()
  if (status.status === 200) {
    complete = true
    break
  }
  await wait(10000)
}
if (!complete) throw new Error('Délai dépassé pour la collecte Infomaniak')

const [snapshot, report] = await Promise.all([
  request('GET', '/snapshot', 30000).then((response) => readBoundedText(response, snapshotLimit)),
  request('GET', '/report', 30000).then((response) => readBoundedText(response, reportLimit)),
])
await mkdir('reports', { recursive: true })
await Promise.all([
  writeFile(`reports/${snapshotFile}`, snapshot),
  writeFile(`reports/${reportFile}`, report),
])
console.log('Candidat et rapport récupérés depuis Infomaniak.')
