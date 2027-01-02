export const importerOrigin = 'https://phsmjjtttj.preview.hosting-ik.com'
export const importPath = '/catalogue-import'
export const importAudience = importerOrigin + importPath
export const snapshotFile = 'officialCatalogueSnapshot.candidate.json'
export const reportFile = 'catalogue-import-report.candidate.md'
export const snapshotLimit = 10 * 1024 * 1024
export const reportLimit = 1024 * 1024

export async function readBoundedText(response, limit) {
  if (Number(response.headers.get('content-length')) > limit || !response.body) {
    throw new Error('Taille de réponse catalogue invalide')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > limit) throw new Error('Réponse catalogue trop volumineuse')
    chunks.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}
