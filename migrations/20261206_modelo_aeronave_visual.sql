-- Visual compartilhado por modelo de aeronave. As aeronaves do mesmo fabricante/modelo
-- herdam as vistas cadastradas aqui; a URL individual da aeronave permanece como fallback.
CREATE TABLE IF NOT EXISTS modelo_aeronave_visual (
  id TEXT PRIMARY KEY,
  fabricante TEXT NOT NULL,
  modelo TEXT NOT NULL,
  imagem_lateral_url TEXT,
  imagem_frontal_url TEXT,
  imagem_topo_url TEXT,
  glb_url TEXT,
  hotspots_json TEXT,
  criado_em TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (fabricante, modelo)
);
