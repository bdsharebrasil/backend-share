CREATE TABLE IF NOT EXISTS custos_voos_emprestimo (
 recibo_id TEXT PRIMARY KEY NOT NULL REFERENCES recibos(id),
 lancamento_id TEXT UNIQUE NOT NULL REFERENCES lancamentos(id),
 voos_ids_json TEXT NOT NULL CHECK(json_valid(voos_ids_json) AND json_array_length(voos_ids_json)>0),
 criado_por TEXT NOT NULL,
 criado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
