-- HEX Mode-S confirmados por duas fontes independentes em 14/12/2026.
-- Não sobrescreve endereços já revisados manualmente no cadastro.
-- PT-WSR: E4A733 (Flightradar24 e AirNav Radar).
-- PR-LRM: E49899 (Flightradar24 e AirNav Radar).
UPDATE aeronave
SET icao_hex = 'E4A733'
WHERE upper(trim(matricula_registro)) = 'PT-WSR'
  AND (icao_hex IS NULL OR trim(icao_hex) = '');

UPDATE aeronave
SET icao_hex = 'E49899'
WHERE upper(trim(matricula_registro)) = 'PR-LRM'
  AND (icao_hex IS NULL OR trim(icao_hex) = '');
