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
