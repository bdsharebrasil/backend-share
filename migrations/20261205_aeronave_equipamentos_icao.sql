ALTER TABLE aeronave ADD COLUMN radio_emergencia_icao TEXT;
ALTER TABLE aeronave ADD COLUMN equipamento_sobrevivencia_icao TEXT;
ALTER TABLE aeronave ADD COLUMN coletes_salva_vidas_icao TEXT;
ALTER TABLE aeronave ADD COLUMN botes_icao TEXT;
ALTER TABLE aeronave ADD COLUMN vencimentos_revisao INTEGER NOT NULL DEFAULT 0;
