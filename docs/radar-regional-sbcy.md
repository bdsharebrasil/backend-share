# Radar regional SBCY
Endpoint interno autenticado: GET /api/interno/radar/sbcy.
Centro: ARP SBCY, conforme AIP DECEA (15°39'00"S 56°07'03"W); raio inicial 35 NM.
Fonte: API oficial adsb.lol, licença ODbL 1.0. Configurar secret ADSB_REGIONAL_API_KEY com cota compatível (30 s = 2880 consultas/dia por instância contínua, além de eventuais consultas de outras instâncias). Não utilizar a cota anônima para operação 24 h. Validar condições de uso, atribuição e cobertura. Não é radar de controle de tráfego aéreo.
Sem chave, responde configurado:false. Nenhuma aeronave simulada. Consulta regional não altera a lógica de rastreio da frota nem grava trajetórias de terceiros. Cache por isolate de 30 s e respeito a Retry-After; para múltiplos painéis/POPs considerar cache coordenado por Durable Object.
