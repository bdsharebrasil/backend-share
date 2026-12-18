ALTER TABLE contas_apagar
  ADD COLUMN lembrete_dias_antes INTEGER
  CHECK (lembrete_dias_antes IS NULL OR lembrete_dias_antes IN (1, 2, 3));
