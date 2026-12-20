-- CHT metadata and private R2 object reference for crew records.
ALTER TABLE tripulacao ADD COLUMN cht_qr_payload TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cht_qr_hash TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cht_pdf_key TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cht_emitida_em TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cma_classe TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cma_validade TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cht_atualizada_em TEXT NULL;
ALTER TABLE tripulacao ADD COLUMN cht_versao INTEGER NOT NULL DEFAULT 0;
