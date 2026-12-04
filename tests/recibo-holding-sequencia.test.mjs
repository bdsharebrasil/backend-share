import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8');

test('recibo de holding usa um cotista-aeronave real como referência técnica da sequência', () => {
  assert.match(source, /let cotistaIdSequencia: string \| null = null/);
  assert.match(source, /const cotistasHolding = await cotistasDoReciboHolding\(/);
  assert.match(source, /cotistaIdSequencia = cotistasHolding\[0\]\?\.id \|\| null/);
  assert.match(source, /body\.cotista_aeronave_id \|\| \(input\.pagador_tipo === 'cotista_aeronave' \? input\.pagador_id : ''\) \|\| cotistaIdSequencia/);
});
