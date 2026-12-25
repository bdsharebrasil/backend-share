import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { statusOperacaoRastreio } from '../src/routes/rastreioRoutes.ts'
import { dadosIcaoAeronave, CadastroAeronaveInvalido } from '../src/lib/cadastroAeronave.ts'

const source = await readFile(new URL('../src/routes/rastreioRoutes.ts', import.meta.url), 'utf8')
const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8')
const cadastro = await readFile(new URL('../src/lib/cadastroAeronave.ts', import.meta.url), 'utf8')
const deploy = await readFile(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8')
const icaoHexMigration = await readFile(new URL('../migrations/20261015_aeronave_icao_hex.sql', import.meta.url), 'utf8')
const rastreioHexMigration = await readFile(new URL('../migrations/20261214_aeronave_hex_rastreio.sql', import.meta.url), 'utf8')

test('proxy ADS-B chama a rota de cache reconhecida pelo Durable Object', () => {
  assert.match(source, /fetch\('https:\/\/adsb-frota\/adsb-frota'/)
  assert.match(worker, /pathname === '\/adsb-frota'/)
  assert.doesNotMatch(source, /fetch\('https:\/\/adsb-frota\/cache'/)
})

test('rastreio D1 tolera aeronave sem coluna icao_hex e mantém fallback por matrícula', () => {
  assert.match(source, /pragma_table_info\('aeronave'\)/)
  assert.match(source, /possuiIcaoHex/)
  assert.match(source, /NULL AS icao_hex/)
  assert.match(source, /matriculas: \[\.\.\.new Set\(alvosRastreio\.map\(\(item\) => item\.matricula_registro\)\.filter\(Boolean\)\)\]/)
})

test('ADS-B recente identifica voo sem AC/DEP e também após status de solo desatualizado', () => {
  const noAr = { no_solo: false, visto_ha_s: 8 }
  const solo = { no_solo: true, visto_ha_s: 5 }
  const desatualizado = { no_solo: false, visto_ha_s: 45 }
  assert.equal(statusOperacaoRastreio('aprovada', noAr), 'em_voo')
  assert.equal(statusOperacaoRastreio('acionado', noAr), 'em_voo')
  assert.equal(statusOperacaoRastreio('em_solo', noAr), 'em_voo')
  assert.equal(statusOperacaoRastreio('acionado', solo), 'em_solo')
  assert.equal(statusOperacaoRastreio('acionado', desatualizado), 'acionado')
  assert.equal(statusOperacaoRastreio('aprovada', null), 'aguardando')
  assert.equal(statusOperacaoRastreio('encerrada', noAr), 'encerrada')
})

test('consulta individual ADS-B aceita matrícula ou hex e preserva o formato ac do endpoint v2', () => {
  assert.match(source, /get\('\/api\/rastreio\/aeronave\/matricula\/:matricula'/)
  assert.match(source, /requireShareInternal\(c\)/)
  assert.match(source, /replace\(\/-\/g, ''\)\.trim\(\)\.toUpperCase\(\)/)
  assert.match(source, /hex: porHex \? \[identificador\] : \[\]/)
  assert.match(source, /matriculas: porHex \? \[\] : \[identificador\]/)
  assert.match(source, /return c\.json\(\{ ac: correspondentes\.map/)
})



test('HEX Mode-S é editável, validado e gravado em maiúsculas no cadastro', () => {
  assert.equal(dadosIcaoAeronave({ icao_hex: 'e4a733' }).icao_hex, 'E4A733')
  assert.equal(dadosIcaoAeronave({ icao_hex: '' }).icao_hex, null)
  assert.throws(() => dadosIcaoAeronave({ icao_hex: 'P46T' }), CadastroAeronaveInvalido)
  assert.match(cadastro, /'icao_hex'/)
  assert.match(source, /UPDATE aeronave SET icao_hex = \?1 WHERE id = \?2/)
})

test('migrations HEX existem, mas não são executadas automaticamente no deploy', () => {
  assert.match(icaoHexMigration, /ALTER TABLE aeronave ADD COLUMN icao_hex TEXT;/)
  assert.match(rastreioHexMigration, /SET icao_hex = 'E4A733'/)
  assert.match(rastreioHexMigration, /SET icao_hex = 'E49899'/)
  assert.doesNotMatch(deploy, /wrangler d1\s+(?:execute|migrations\s+apply)\b/)
})
