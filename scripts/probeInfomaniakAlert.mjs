const expectedRef = 'refs/heads/test/infomaniak-catalogue-pilot'

if (process.env.GITHUB_REF !== expectedRef || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
  throw new Error('Cet essai doit être lancé manuellement depuis sa branche GitHub dédiée.')
}

const response = await fetch('https://api.a658yg-catalogue.ch/api/health', {
  signal: AbortSignal.timeout(15000),
})

if (!response.ok) throw new Error(`Accès à Infomaniak en échec (HTTP ${response.status}).`)

const health = await response.json()

if (health.ok !== true || health.service !== 'catalogue-search-api') {
  throw new Error('La réponse ne correspond pas au service catalogue Infomaniak.')
}

console.log('Accès HTTPS GitHub Actions → Infomaniak confirmé en lecture seule.')
throw new Error('ÉCHEC VOLONTAIRE — essai de l’alerte catalogue A658-YG.')
