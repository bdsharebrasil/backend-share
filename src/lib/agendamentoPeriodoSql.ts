/**
 * Regra inclusiva para listar um agendamento quando seu intervalo de operação
 * [data_agendada, data_fim] cruza o período consultado [inicio, fim].
 * Os parâmetros ?1 e ?2 são, respectivamente, início e fim do período.
 */
export const AGENDAMENTO_SOBREPOE_PERIODO_SQL = `
  date(s.data_agendada) <= date(?2)
  AND date(s.data_agendada, '+' || (MAX(COALESCE(s.dias_duracao, 1), 1) - 1) || ' days') >= date(?1)
`;
