export type Env = {
  QUIZ_HASH_SECRET?: string
  QUIZ_ALLOWED_ORIGINS?: string
  AISWEB_API_KEY: string
  AISWEB_API_PASS: string
  // Plano de voo: chave pública de navegador do CARTO Basemaps (vai na URL
  // do tile como ?key=) e chave server-side da REDMET/DECEA (nunca no front).
  // O secret já cadastrado no Worker chama-se REDEMET_API_KEY; REDMET_API_KEY
  // é aceito como alias para não exigir renomear o secret.
  CARTO_API_KEY?: string
  REDMET_API_KEY?: string
  REDEMET_API_KEY?: string
  CACHE_KV: KVNamespace
  RATE_LIMITER: DurableObjectNamespace
  FILES: R2Bucket
  SHARE_FILES?: R2Bucket
  SHARE_DB: D1Database
  RESEND_API_KEY: string
  INTERNAL_TOKEN: string
  EMAIL_FROM: string
  SUPABASE_URL: string
  SUPABASE_ANON_KEY: string
  SUPABASE_SERVICE_ROLE_KEY: string
  VITE_SUPABASE_PUBLISHABLE_KEY?: string
  WINSOCK_VALUATION_URL: string
  WINSOCK_API_KEY: string
  WINSOCK_AUTH_HEADER?: string
  WINSOCK_AUTH_PREFIX?: string
  ANTHROPIC_API_KEY: string
  GEMINI_API_KEY?: string
  ALLOWED_ORIGINS?: string
  TELEGRAM_BOT_TOKEN?: string
  CLIENT_SESSION_SECRET?: string
  CLIENT_SESSION_TTL_SECONDS?: string
  CLOUDFLARE_TURN_KEY_ID?: string
  CLOUDFLARE_TURN_API_TOKEN?: string
  MEETING_ROOMS: DurableObjectNamespace
  R2_PUBLIC_URL?: string
  ADSB_PROVIDER?: string
  ADSB_REGIONAL_API_KEY?: string
  API_OPENSTREETMAP?: string
  SIGMA_USUARIO_KEY?: string
  SIGMA_SENHA_KEY?: string
  PLN_ENVIO_HABILITADO?: string
}
