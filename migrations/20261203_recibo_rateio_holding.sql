ALTER TABLE recibos ADD COLUMN holding_id TEXT REFERENCES holdings(id);
ALTER TABLE recibos ADD COLUMN categoria_despesa_subcategoria TEXT;
