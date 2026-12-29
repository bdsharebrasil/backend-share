type StorageContext = {
  env: {
    FILES: R2Bucket
    SHARE_FILES?: R2Bucket
  }
}

export function shareBrasilBucket(c: StorageContext): R2Bucket {
  return c.env.SHARE_FILES || c.env.FILES
}

function objetoAusente(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const dados = error as { code?: unknown; status?: unknown; message?: unknown }
  return Number(dados.code) === 10007
    || Number(dados.status) === 404
    || String(dados.message ?? '').toLowerCase().includes('specified key does not exist')
}

async function tentarObjeto(bucket: R2Bucket, key: string): Promise<R2ObjectBody | null> {
  try {
    return await bucket.get(key)
  } catch (error) {
    if (objetoAusente(error)) return null
    throw error
  }
}

export async function getShareBrasilObject(bucket: R2Bucket, key: string): Promise<R2ObjectBody | null> {
  const limpa = String(key || '').replace(/^\/+/, '')
  if (!limpa) return null
  const object = await tentarObjeto(bucket, limpa)
  if (object) return object
  // No bucket `share`, a chave correta não repete a pasta `share/`.
  // Chaves legadas gravadas como `share/...` (ou o contrário) ainda são aceitas.
  const alternativa = limpa.startsWith('share/') ? limpa.slice('share/'.length) : `share/${limpa}`
  return alternativa ? tentarObjeto(bucket, alternativa) : null
}

export function shareBrasilFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180)
}

export function normalizarPastaUpload(value: unknown, fallback = 'geral'): string {
  const folder = String(value ?? fallback).trim().replace(/^\/+|\/+$/g, '')
  if (!folder || folder.length > 120 || folder.split('/').some(segment => !/^[a-zA-Z0-9_-]+$/.test(segment))) {
    throw new Error('pasta_invalida')
  }
  return folder
}

export async function salvarArquivoShareBrasil(
  c: StorageContext,
  userId: string,
  file: File,
  pasta: string,
): Promise<string> {
  if (!file.size) throw new Error('arquivo_vazio')
  if (file.size > 25 * 1024 * 1024) throw new Error('arquivo_excede_25mb')
  const pastaNormalizada = pasta.replace(/^\/+/, '').replace(/^share\/+/, '')
  const key = `${pastaNormalizada}/${userId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${shareBrasilFileName(file.name)}`
  await shareBrasilBucket(c).put(key, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type || 'application/octet-stream' },
  })
  return key
}

export function chaveStorageDeUrl(valor: unknown): string {
  const bruto = String(valor ?? '').trim()
  if (!bruto) return ''
  try {
    const url = new URL(bruto)
    const queryKey = url.searchParams.get('key')
    if (queryKey) return queryKey
    const caminho = decodeURIComponent(url.pathname).replace(/^\/+/, '')
    const marcador = caminho.indexOf('share/')
    return marcador >= 0 ? caminho.slice(marcador) : caminho
  } catch {
    return bruto.replace(/^\/+/, '')
  }
}
