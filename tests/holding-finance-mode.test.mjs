import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { normalizeHoldingFinanceMode } from '../src/financeiro/holdingFinanceMode.ts';

const worker = await readFile(new URL('../src/worker.ts', import.meta.url), 'utf8');

test('normaliza os modos persistidos de fluxo financeiro', () => {
  assert.equal(normalizeHoldingFinanceMode('share'), 'share');
  assert.equal(normalizeHoldingFinanceMode('SHARE'), 'share');
  assert.equal(normalizeHoldingFinanceMode('própria'), 'propria');
  assert.equal(normalizeHoldingFinanceMode('cotistas'), 'propria');
  assert.equal(normalizeHoldingFinanceMode('outro'), null);
});

test('cadastro usa a coluna existente fluxo_financeiro e não inventa administracao_financeira', () => {
  assert.match(worker, /fluxo_financeiro/);
  assert.doesNotMatch(worker, /administracao_financeira/);
});

test('cadastro de sócio holding exige aeronave vinculada e grava código e modelo no cotista', () => {
  assert.match(worker, /holding_sem_aeronave_vinculada/);
  assert.match(worker, /INSERT INTO cotista_aeronave \(id, socio_id, aeronave_id, percentual_sociedade, modelo_aeronave, codigo_cliente, status\)/);
  assert.match(worker, /aeronave\.modelo \|\| null, holding\.codigo_cliente/);
  assert.match(worker, /INSERT INTO hold_socios \(id, cotista_id, nome, cpf/);
  assert.match(worker, /UPDATE cotista_aeronave SET socio_id = \? WHERE id = \?/);
  assert.doesNotMatch(worker, /hold_socios \([^)]*cotista_id[^)]*\) VALUES \(\?, NULL/);
});

test('vínculo de sócio existente também propaga código e modelo e associa a aeronave à holding', () => {
  const start = worker.indexOf("app.post('/api/sharebrasil/socios/:id/aeronave',")
  const end = worker.indexOf("\napp.", start + 1)
  const rota = worker.slice(start, end)

  assert.match(rota, /holding\.aeronave_id && holding\.aeronave_id !== aeronaveId/)
  assert.match(rota, /INSERT INTO cotista_aeronave \(id, socio_id, aeronave_id, percentual_sociedade, modelo_aeronave, codigo_cliente, status\)/)
  assert.match(rota, /aeronave\.modelo \|\| null, holding\.codigo_cliente/)
  assert.match(rota, /UPDATE hold_socios SET cotista_id = \? WHERE id = \?/)
  assert.match(rota, /UPDATE holdings SET aeronave_id = \? WHERE id = \?/)
});

test('vínculos de aeronave podem ser editados e inativados sem apagar histórico', () => {
  assert.match(worker, /app\.patch\('\/api\/sharebrasil\/cotista-aeronave\/:id'/);
  assert.match(worker, /app\.delete\('\/api\/sharebrasil\/cotista-aeronave\/:id'/);
  assert.match(worker, /UPDATE cotista_aeronave SET status = 'inativo'/);
});
