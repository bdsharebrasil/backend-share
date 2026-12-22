const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send'
const EXPO_TOKEN_RE = /^(Exponent|Expo)PushToken\[[^\]]+\]$/
const MAX_TOKEN_LENGTH = 256
const MAX_BATCH_SIZE = 100

export type PushPlatform = 'ios' | 'android'

export type PushMessage = {
  title: string
  body: string
  data?: Record<string, unknown>
}

type StoredPushToken = {
  id: string
  token: string
}

type ExpoTicket = {
  status?: string
  details?: { error?: string }
}

async function pushTokensTableExists(db: D1Database): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS presente
    FROM sqlite_master
    WHERE type = 'table' AND name = 'notificacoes_push_tokens'
    LIMIT 1
  `).first<{ presente: number }>()
  return Boolean(row?.presente)
}

export function isValidExpoPushToken(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TOKEN_LENGTH && EXPO_TOKEN_RE.test(value.trim())
}

export function normalizePushToken(value: unknown): string | null {
  if (!isValidExpoPushToken(value)) return null
  return value.trim()
}

export async function upsertPushToken(
  db: D1Database,
  userId: string,
  input: { token: string; plataforma: PushPlatform; appId: string; deviceId?: string | null },
): Promise<void> {
  if (!await pushTokensTableExists(db)) return
  await db.prepare(`
    INSERT INTO notificacoes_push_tokens
      (id, user_id, token, plataforma, app_id, device_id, ativo, ultimo_uso_em, criado_em, atualizado_em)
    VALUES (?, ?, ?, ?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    ON CONFLICT(token) DO UPDATE SET
      user_id = excluded.user_id,
      plataforma = excluded.plataforma,
      app_id = excluded.app_id,
      device_id = excluded.device_id,
      ativo = 1,
      ultimo_uso_em = CURRENT_TIMESTAMP,
      atualizado_em = CURRENT_TIMESTAMP
  `).bind(crypto.randomUUID(), userId, input.token, input.plataforma, input.appId, input.deviceId || null).run()
}

export async function deactivatePushToken(db: D1Database, userId: string, token: string): Promise<void> {
  if (!await pushTokensTableExists(db)) return
  await db.prepare('UPDATE notificacoes_push_tokens SET ativo = 0, atualizado_em = CURRENT_TIMESTAMP WHERE user_id = ? AND token = ?')
    .bind(userId, token).run()
}

async function sendBatch(db: D1Database, tokens: StoredPushToken[], message: PushMessage): Promise<void> {
  if (!tokens.length) return
  const response = await fetch(EXPO_PUSH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(tokens.map(({ token }) => ({
      to: token,
      title: message.title,
      body: message.body,
      sound: 'default',
      priority: 'high',
      channelId: 'voos',
      data: message.data || {},
    }))),
  })
  if (!response.ok) throw new Error(`Expo Push HTTP ${response.status}`)
  const payload = await response.json() as { data?: ExpoTicket[] }
  const tickets = Array.isArray(payload.data) ? payload.data : []
  const invalidIds = tickets
    .map((ticket, index) => ticket?.details?.error && ['DeviceNotRegistered', 'InvalidCredentials'].includes(ticket.details.error) ? tokens[index]?.id : null)
    .filter((id): id is string => Boolean(id))
  if (invalidIds.length) {
    const placeholders = invalidIds.map(() => '?').join(',')
    await db.prepare(`UPDATE notificacoes_push_tokens SET ativo = 0, atualizado_em = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`).bind(...invalidIds).run()
  }
}

export async function sendPushToUsers(db: D1Database, userIds: string[], message: PushMessage): Promise<void> {
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))]
  if (!uniqueUserIds.length) return
  if (!await pushTokensTableExists(db)) return
  const placeholders = uniqueUserIds.map(() => '?').join(',')
  const result = await db.prepare(`SELECT id, token FROM notificacoes_push_tokens WHERE ativo = 1 AND user_id IN (${placeholders})`)
    .bind(...uniqueUserIds).all<StoredPushToken>()
  const tokens = result.results || []
  for (let index = 0; index < tokens.length; index += MAX_BATCH_SIZE) {
    await sendBatch(db, tokens.slice(index, index + MAX_BATCH_SIZE), message)
  }
}

export async function userIdsForCrew(db: D1Database, crewIds: string[]): Promise<string[]> {
  const uniqueCrewIds = [...new Set(crewIds.filter(Boolean))]
  if (!uniqueCrewIds.length) return []
  const placeholders = uniqueCrewIds.map(() => '?').join(',')
  const rows = await db.prepare(`
    SELECT COALESCE(t.user_id, (
      SELECT p.id FROM user_profiles p
      WHERE NULLIF(trim(t.canac), '') IS NOT NULL
        AND lower(trim(p.canac)) = lower(trim(t.canac))
      ORDER BY p.id LIMIT 1
    )) AS user_id
    FROM tripulacao t
    WHERE t.id IN (${placeholders})
  `).bind(...uniqueCrewIds).all<{ user_id: string | null }>()
  return [...new Set((rows.results || []).map(row => row.user_id).filter((id): id is string => Boolean(id)))]
}

export async function notifyFlightCrew(
  db: D1Database,
  crewIds: string[],
  message: PushMessage,
): Promise<void> {
  const userIds = await userIdsForCrew(db, crewIds)
  await sendPushToUsers(db, userIds, message)
}
