export type HoldingFinanceMode = 'share' | 'propria'

/** Valores canônicos persistidos em holdings.fluxo_financeiro. */
export function normalizeHoldingFinanceMode(value: unknown): HoldingFinanceMode | null {
  const normalized = String(value ?? '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  if (normalized === 'share') return 'share'
  if (['propria', 'proprio', 'cotista', 'cotistas'].includes(normalized)) return 'propria'
  return null
}
