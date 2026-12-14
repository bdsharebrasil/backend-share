import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const route = await readFile(new URL('../src/financeiro/enviosPagamentoRoutes.ts', import.meta.url), 'utf8');
const kernel = await readFile(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8');

const conversionStart = route.indexOf("enviosPagamentoRoutes.post('/envios-pagamento/:id/converter'");
const conversionEnd = route.indexOf('\n})', conversionStart);
const conversion = route.slice(conversionStart, conversionEnd);

test('conversão de reembolso Holding não exige email; reembolso fora da Holding continua protegido', () => {
  assert.match(conversion, /const envioHolding = String\(request\.tipo_caixa \?\? ''\)\.toUpperCase\(\) === 'HOLDING'/);
  assert.match(conversion, /request\.tipo === 'reembolso' && !envioHolding && !request\.solicitacao_relatorio_id && !\['EMAIL_ENVIADO', 'CONVERTIDO'\]/);
  assert.match(conversion, /envie_o_email_antes_de_converter/);
});

test('conversão programada da Holding cria movimento em aberto, sem baixa direta, e retém documentos compartilhados', () => {
  assert.match(kernel, /status: direct \? 'PAGO' : 'EM_ABERTO'/);
  assert.match(kernel, /pago_diretamente: direct \? 1 : 0/);
  assert.match(kernel, /\.\.\.buildDocumentFields\(command\.anexos_json\)/);
  assert.match(kernel, /holdingAllocationStatements\([\s\S]*buildDocumentFields\(command\.anexos_json, line\.cotistaId\)/);
});
