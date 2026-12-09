-- Despesa antecipada pela Share cujo reembolso será consolidado no relatório do voo.
-- Registros históricos permanecem NULL: não importar reembolsos avulsos já constituídos.
ALTER TABLE envio_despesas ADD COLUMN solicitacao_relatorio_id TEXT REFERENCES solicitacoes_reserva_voo(id);
CREATE INDEX IF NOT EXISTS idx_envio_despesas_solicitacao_relatorio ON envio_despesas(solicitacao_relatorio_id) WHERE solicitacao_relatorio_id IS NOT NULL;

-- Protege a janela entre consultar o relatório e registrar um novo adiantamento.
CREATE TRIGGER IF NOT EXISTS trg_envio_relatorio_aberto
BEFORE UPDATE OF solicitacao_relatorio_id ON envio_despesas
WHEN NEW.solicitacao_relatorio_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM solicitacoes_reserva_voo s JOIN relatorio_despesa_viagem r
    ON r.numero_voo = s.numero_voo AND r.aeronave_id = s.aeronave_id AND r.cliente_id = s.cliente_id
    AND COALESCE(NULLIF(TRIM(r.socio_id), ''), '') = COALESCE(NULLIF(TRIM(s.socio_id), ''), '')
  WHERE s.id = NEW.solicitacao_relatorio_id
    AND LOWER(COALESCE(r.status, 'rascunho')) NOT IN ('rascunho', 'ajuste_necessario')
)
BEGIN
  SELECT RAISE(ABORT, 'relatorio_voo_ja_finalizado');
END;
