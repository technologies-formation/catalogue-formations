import {buildCataloguePathway} from './catalogueProvenance.mjs'
import {readConsumptionEnvironment,trackConsumption,calculatedUsage,reportingTokenMatches,handleConsumptionRequest} from './consumptionLedger.mjs'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { positiveIntegerEnv } from './config.mjs'
import { searchWithLuna } from './llmSearch.mjs'
import { catalogueStore, catalogueSyncEnabled, initializeCatalogue, startCatalogueSync } from './catalogueRuntime.mjs'
import {
  PathwayInputError,
  isPathwayAssistantEnabled,
  validatePathwayInput,
} from './pathwayAssistant.mjs'
import { buildPathwayWithLuna } from './pathwayEngine.mjs'
import { createStaticFrontendHandler } from './staticFrontend.mjs'
import { createCorsHandler } from './cors.mjs'
import { handleProfileReferences } from './profileReferences.mjs'
import {createPublicCatalogueRuntime,publicCatalogueUsage} from './publicPilotRuntime.mjs'
import {PublicCostError} from './publicCostPolicy.mjs'
import { searchCourses } from '../src/domain/courseSearch.js'

const consumption=readConsumptionEnvironment(process.env)
const PORT = Number(process.env.PORT || 8787)
const IS_PRODUCTION = process.env.NODE_ENV === 'production'

const RATE_LIMIT_MAX = positiveIntegerEnv('RATE_LIMIT_MAX', 10)
const RATE_LIMIT_WINDOW_MS = positiveIntegerEnv(
  'RATE_LIMIT_WINDOW_MS',
  600_000,
  1_000,
)
const TRUST_PROXY = process.env.TRUST_PROXY === 'true'
const MAX_CONCURRENT_SEARCHES = positiveIntegerEnv(
  'MAX_CONCURRENT_SEARCHES',
  1,
)

let activeLunaSearches = 0
const rateLimits = new Map()
const classicSearchRateLimits = new Map()
const serveStaticFrontend = createStaticFrontendHandler()
const publicCatalogue=createPublicCatalogueRuntime({
  privateDirectories:consumption?[consumption.ledger.directory]:[],
  getCatalogue:()=>catalogueStore.current(),
  async runExclusive(run){
    if(activeLunaSearches>=MAX_CONCURRENT_SEARCHES)throw new PublicCostError('public_busy')
    activeLunaSearches++
    try{return await run()}finally{activeLunaSearches--}
  },
  observe:(action,run)=>trackConsumption(consumption?.ledger,'assistant',action,run,publicCatalogueUsage),
})

function getClientIp(request) {
  if (TRUST_PROXY) {
    const forwarded = request.headers['x-forwarded-for']

    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim()
    }
  }

  return request.socket.remoteAddress || 'unknown'
}

function applyRateLimit(request, response, limits = rateLimits) {
  const now = Date.now()

  for (const [ip, entry] of limits) {
    if (now >= entry.resetAt) {
      limits.delete(ip)
    }
  }

  const clientIp = getClientIp(request)

  let entry = limits.get(clientIp)

  if (!entry || now >= entry.resetAt) {
    entry = {
      count: 0,
      resetAt: now + RATE_LIMIT_WINDOW_MS,
    }
  }

  entry.count += 1
    limits.set(clientIp, entry)

  if (entry.count > RATE_LIMIT_MAX) {
    const retryAfter = Math.max(
      1,
      Math.ceil((entry.resetAt - now) / 1_000),
    )

    response.setHeader('Retry-After', String(retryAfter))

    sendJson(response, 429, {
      error: 'Trop de recherches. Merci de réessayer plus tard.',
    })

    return false
  }

  return true
}

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
)

const applyCors = createCorsHandler({
  allowedOrigins: ALLOWED_ORIGINS,
  isProduction: IS_PRODUCTION,
})

function sendJson(response, status, data) {
  response.statusCode = status
  response.setHeader('Content-Type', 'application/json; charset=utf-8')

  if (!response.hasHeader('Cache-Control')) {
    response.setHeader('Cache-Control', 'no-store')
  }

  response.end(JSON.stringify(data))
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function readJson(request) {
  let body = ''

  for await (const chunk of request) {
    body += chunk

    if (body.length > 16_000) {
      throw new HttpError(413, 'Requête trop volumineuse')
    }
  }

  try {
    return JSON.parse(body || '{}')
  } catch {
    throw new HttpError(400, 'Le corps de la requête doit être un JSON valide')
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(
    request.url,
    `http://${request.headers.host || 'localhost'}`
  )

  if(handleConsumptionRequest(consumption,request,response,url))return
  if(await publicCatalogue.handler(request,response,url))return
  if (!applyCors(request, response)) {
    sendJson(response, 403, {
      error: 'Origin non autorisée',
    })
    return
  }

  if (handleProfileReferences(request, response, url, catalogueStore.current().search.courses)) return

  if (
    request.method === 'OPTIONS' &&
    (
      url.pathname === '/api/search' ||
      url.pathname === '/api/pathway' ||
      url.pathname === '/api/health'
    )
  ) {
    response.writeHead(204)
    response.end()
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/health') {
    sendJson(response, 200, {
      ok: true,
      service: 'catalogue-search-api',
      openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
      pathwayAssistantEnabled: isPathwayAssistantEnabled(),
      publicPilotEnabled:publicCatalogue.enabled,
      catalogue: { syncEnabled: catalogueSyncEnabled, ...catalogueStore.status() },
    })
    return
  }

  if (request.method === 'GET' && url.pathname === '/api/catalogue') {
    const current = catalogueStore.current()
    const etag = `"${current.metadata.snapshotHash}"`

    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, {
        ETag: etag,
        'Cache-Control': 'no-cache',
      })
      response.end()
      return
    }

    response.setHeader('ETag', etag)
    response.setHeader('Cache-Control', 'no-cache')
    sendJson(response, 200, {
      courses: current.search.courses.map(course=>({...course,officialData:{...course.officialData,durationRaw:current.search.detailedByCode.get(course.code)?.duration??'',sourceSnapshotDate:current.metadata.snapshotDate,scheduledOpeningDates:current.search.detailedByCode.get(course.code)?.sessionAvailability?.scheduledOpeningDates??[]}})),
      catalogue: catalogueStore.status(),
    })
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/catalogue/classic-search') {
    try {
      if (!applyRateLimit(request, response, classicSearchRateLimits)) return
      const body = await readJson(request)
      const query = typeof body?.query === 'string' ? body.query.trim() : ''
      if (!query || query.length > 1_000) {
        throw new HttpError(400, 'Une recherche de 1 000 caractères maximum est requise')
      }

      const current = catalogueStore.current()
      const courses = searchCourses(current.search.courses, query).map((course) => ({
        code: course.code,
        title: course.officialData?.titleRaw || course.title || course.code,
        offers: course.catalogueOffers,
        sourceUrl: course.sourceUrl,
        hasOpenSession: course.officialData?.hasOpenSession === true,
        hasScheduledSession: course.officialData?.hasScheduledSession === true,
      }))
      sendJson(response, 200, { courses, catalogue: current.metadata })
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message })
      } else {
        sendJson(response, 500, { error: 'Recherche classique indisponible' })
      }
    }
    return
  }

  if (request.method === 'POST' && url.pathname === '/api/pathway') {
    const requestId = randomUUID()
    const startedAt = Date.now()

    response.setHeader('X-Request-Id', requestId)

    if (!isPathwayAssistantEnabled()) {
      sendJson(response, 503, {
        error: 'L assistant de parcours est désactivé',
      })
      return
    }

    try {
      if (!applyRateLimit(request, response)) return

      const profile = validatePathwayInput(await readJson(request))

      if (activeLunaSearches >= MAX_CONCURRENT_SEARCHES) {
        response.setHeader('Retry-After', '5')
        sendJson(response, 503, {
          error: 'Le service traite déjà une demande. Merci de réessayer dans quelques secondes.',
        })
        return
      }

      activeLunaSearches += 1

      let result

      try {
        const fromAssistant=consumption && reportingTokenMatches(request.headers['x-a658-report-token'],consumption.token)
        result = await trackConsumption(consumption?.ledger,fromAssistant?'assistant':'catalogue','pathway',()=>buildCataloguePathway(profile,catalogueStore.current(),buildPathwayWithLuna),calculatedUsage)
      } finally {
        activeLunaSearches -= 1
      }

      console.log(JSON.stringify({
        event: 'pathway',
        requestId,
        status: 200,
        durationMs: Date.now() - startedAt,
        usage: result.usage ?? {},
      }))

      sendJson(response, 200, {
        ok: true,
        profile,
        ...result,
      })
    } catch (error) {
      if (error instanceof HttpError || error instanceof PathwayInputError) {
        sendJson(response, error.status, {
          error: error.message,
        })
        return
      }

      console.error(JSON.stringify({
        event: 'pathway-error',
        requestId,
        status: 500,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.name : 'UnknownError',
      }))

      sendJson(response, 500, {
        error: 'L assistant de parcours est momentanément indisponible',
      })
    }

    return
  }

  if (request.method === 'POST' && url.pathname === '/api/search') {
    const requestId = randomUUID()
    const startedAt = Date.now()

    response.setHeader('X-Request-Id', requestId)

    try {
      if (!applyRateLimit(request, response)) {
        console.log(
          JSON.stringify({
            event: 'search',
            requestId,
            status: 429,
            durationMs: Date.now() - startedAt,
          }),
        )
        return
      }

      const body = await readJson(request)

      if (typeof body.query !== 'string') {
        throw new HttpError(400, 'Le champ query doit être une chaîne de caractères')
      }

      const query = body.query.trim()

      if (!query) {
        throw new HttpError(400, 'Le champ query est obligatoire')
      }

      if (query.length > 1_000) {
        throw new HttpError(
          422,
          'La recherche est trop longue (1 000 caractères maximum)',
        )
      }

      if (activeLunaSearches >= MAX_CONCURRENT_SEARCHES) {
        response.setHeader('Retry-After', '5')

        console.log(
          JSON.stringify({
            event: 'search',
            requestId,
            status: 503,
            durationMs: Date.now() - startedAt,
            reason: 'concurrency-limit',
          }),
        )

        sendJson(response, 503, {
          error: 'Le service traite déjà une recherche. Merci de réessayer dans quelques secondes.',
        })
        return
      }

      activeLunaSearches += 1
      const searchCatalogueVersion={snapshotDate:catalogueStore.current().metadata.snapshotDate,snapshotHash:catalogueStore.current().metadata.snapshotHash}

      let result

      try {
        result = await trackConsumption(consumption?.ledger,consumption&&reportingTokenMatches(request.headers['x-a658-report-token'],consumption.token)?'assistant':'catalogue','search',()=>searchWithLuna(query),calculatedUsage)
      } finally {
        activeLunaSearches -= 1
      }

      console.log(
        JSON.stringify({
          event: 'search',
          requestId,
          status: 200,
          durationMs: Date.now() - startedAt,
          usage: result.usage ?? {},
        }),
      )

      sendJson(response, 200, {
        ok: true,
        query,
        ...result,
        catalogue:searchCatalogueVersion,
      })
    } catch (error) {
      if (error instanceof HttpError) {
        console.log(
          JSON.stringify({
            event: 'search',
            requestId,
            status: error.status,
            durationMs: Date.now() - startedAt,
          }),
        )

        sendJson(response, error.status, {
          error: error.message,
        })
        return
      }

      console.error(
        JSON.stringify({
          event: 'search-error',
          requestId,
          status: 500,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.name : 'UnknownError',
        }),
      )

      sendJson(response, 500, {
        error: 'Le service de recherche est momentanément indisponible',
      })
    }

    return
  }

  if (url.pathname === '/api/search' || url.pathname === '/api/pathway' || url.pathname === '/api/catalogue/classic-search') {
    response.setHeader('Allow', 'POST')
    sendJson(response, 405, {
      error: 'Method Not Allowed',
    })
    return
  }

  if (url.pathname === '/api/health' || url.pathname === '/api/catalogue') {
    response.setHeader('Allow', 'GET')
    sendJson(response, 405, {
      error: 'Method Not Allowed',
    })
    return
  }

  if (await serveStaticFrontend(request, response, url)) {
    return
  }

  sendJson(response, 404, {
    error: 'Not found',
  })
})

await initializeCatalogue()
server.once('listening', () => {
  const stopSync = startCatalogueSync()
  server.once('close', stopSync)
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Catalogue Search API : http://localhost:${PORT}`)
  console.log(
    `OPENAI_API_KEY : ${
      process.env.OPENAI_API_KEY ? 'configurée ✅' : 'absente ❌'
    }`
  )
  console.log('Mode /api/search : LUNA + rappel lexical — appels OpenAI actifs')
  console.log(publicCatalogue.enabled?'Pilote public du catalogue : accès serveur protégé activé.':'Pilote public du catalogue : désactivé.')
  console.log(`Frontend statique : ${process.env.NODE_ENV === 'production' ? 'racine du service si dist est présent' : 'disponible si dist est présent'}`)
})
