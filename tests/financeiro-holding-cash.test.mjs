import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const routes = await readFile(new URL('../src/financeiro/movimentosHoldingRoutes.ts', import.meta.url), 'utf8');
const financeiro = await readFile(new URL('../src/financeiroRoutes.ts', import.meta.url), 'utf8');
const kernel = await readFile(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8');
const dashboard = await readFile(new URL('../src/financeiro/dashboardCotistaRoutes.ts', import.meta.url), 'utf8');
const operations = await readFile(new URL('../src/financeiro/FinanceiroOperations.ts', import.meta.url), 'utf8');
const settlement = await readFile(new URL('../src/financeiro/baixarMovimentoHolding.ts', import.meta.url), 'utf8');

test('criação de movimento Holding grava no caixa HOLD e aceita os fluxos financeiros próprios', () => {
  assert.match(routes, /post\('\/movimentos-holding'/);
  assert.match(routes, /registrarMovimentacaoHolding\(c\.env\.SHARE_DB, body, c\.get\('userId'\) \|\| null\)/);
  assert.match(operations, /\['ENTRADA', 'SAIDA', 'APORTE', 'ESTORNO', 'REEMBOLSO'\]\.includes\(fluxo\)/);
  assert.match(operations, /INSERT INTO movimentos_holding[\s\S]*VALUES \(\?, \?, \?, \?, 'HOLD'/);
  assert.match(operations, /data_emissao, data_vencimento, periodicidade, descricao, numero_doc/);
  assert.match(operations, /nullable\(data\.numero_doc\)/);
  assert.match(operations, /const periodicidade = text\(data\.periodicidade \|\| 'ÚNICO'\)/);
  assert.match(operations, /PERIODICIDADES_RATEIO[\s\S]*periodicidade_holding_invalida/);
  assert.match(operations, /fornecedor_id, fornecedor_nome, categoria_id, categoria_nome/);
  assert.match(operations, /INSERT INTO rateio_hold[\s\S]*\(id, movimento_id,/);
  assert.match(operations, /rateio_nao_confere_com_movimento/);
  assert.match(kernel, /'movimentos_holding',[\s\S]{0,500}\.\.\.buildDocumentFields\(command\.anexos_json\)/);
  assert.match(kernel, /holdingAllocationStatements\([\s\S]*buildDocumentFields\(command\.anexos_json, line\.cotistaId\)/);
  assert.match(kernel, /status: direct \? 'PAGO' : 'EM_ABERTO'/);
});

test('fornecedor é validado contra fornecedores_favoritos e nome é resolvido pelo cadastro', () => {
  assert.match(operations, /FROM fornecedores_favoritos WHERE id = \? LIMIT 1/);
  assert.match(routes, /COALESCE\(NULLIF\(TRIM\(mh\.fornecedor_nome\), ''\), NULLIF\(TRIM\(ff\.apelido\), ''\), ff\.nome_completo\) AS fornecedor_nome/);
  assert.match(operations, /fornecedor_holding_invalido/);
});

test('opções do caixa Holding incluem os sócios com nome e holding vinculada', () => {
  assert.match(routes, /SELECT id, COALESCE\(NULLIF\(TRIM\(nome\), ''\), id\) AS nome, holding_id[\s\S]*FROM hold_socios/);
  assert.match(routes, /return c\.json\(\{ holdings, contas_bancarias: contasBancarias, socios \}\)/);
});

test('baixa converte entradas em RECEBIDO e saídas em PAGO e aceita somente conta da mesma Holding', () => {
  assert.match(routes, /baixarMovimentoHolding\(c\.env\.SHARE_DB, movimentoId, body, userId\)/);
  assert.match(settlement, /const statusFinal = entrada \? 'RECEBIDO' : 'PAGO'/);
  assert.match(settlement, /SELECT id, tipo_caixa, holding_id FROM contas_bancarias WHERE id = \? AND ativo = 1 LIMIT 1/);
  assert.match(settlement, /\['HOLDING', 'HOLD'\]\.includes\(String\(conta\?\.tipo_caixa \?\? ''\)\.toUpperCase\(\)\)/);
  assert.match(settlement, /conta\?\.holding_id === movimento\.holding_id/);
  assert.match(settlement, /SET status = \?, data_pagamento = \?, conta_bancaria_id = \?/);
  assert.ok(settlement.includes('UPDATE rateio_hold SET status = ?, data_pagamento = ?, valor_pago_real_centavos = valor_rateado_centavos, pago_diretamente = ?'));
});

test('documento e comprovante Holding são atualizáveis separadamente e o comprovante anterior não é apagado na baixa', () => {
  assert.match(financeiro, /if \(origem === 'movimentos_holding'\)[\s\S]*\['numero_doc', 'url_doc', 'numero_nf', 'url_nf', 'numero_recibo', 'url_recibo', 'numero_boleto', 'url_boleto', 'numero_demonstrativo', 'url_demonstrativo', 'comprovante_url'\]/);
  assert.match(settlement, /comprovante_url = COALESCE\(\?, comprovante_url\)/);
  assert.match(routes, /mh\.numero_doc, mh\.url_doc, mh\.numero_nf, mh\.url_nf, mh\.numero_recibo, mh\.url_recibo, mh\.numero_boleto, mh\.url_boleto, mh\.numero_demonstrativo, mh\.url_demonstrativo, mh\.comprovante_url/);
  assert.match(kernel, /export async function settlePayable[\s\S]*?nullableText\(row\.comprovante_pagamento_url\)[\s\S]*?nullableText\(movimentoHolding\?\.comprovante_url\)[\s\S]*?nullableText\(lancamento\?\.comprovante_url\)/);
});

test('baixas posteriores Share preservam comprovantes já anexados separadamente do documento', () => {
  assert.match(kernel, /export async function settleShareExpense[\s\S]*?nullableText\(row\.comprovante_url\)/);
  assert.match(kernel, /export async function settleShareRevenue[\s\S]*?nullableText\(row\.comprovante_url\)/);
});

test('fila de pendências inclui somente saídas e aportes não recebem vencimento nem ficam abertos', () => {
  assert.match(routes, /UPPER\(mh\.fluxo\) = 'SAIDA'/);
  assert.match(routes, /UPPER\(mh\.status\) IN \('EM_ABERTO', 'EM_ATRASO', 'AGUARDANDO_REEMBOLSO'\)/);
  assert.match(routes, /COALESCE\(mh\.pago_diretamente, 0\) = 0/);
  assert.match(operations, /const dataVencimento = fluxo === 'APORTE' \? null : nullable\(data\.data_vencimento\) \?\? dataEmissao/);
  assert.match(operations, /const status = fluxo === 'APORTE' \? 'APORTE_MENSAL' : 'EM_ABERTO'/);
  assert.match(operations, /ehAporte \? 'FIXO' : text\(data\.tipo_rateio \|\| 'VOO_EMPRESTIMO'\)/);
  assert.match(operations, /ehAporte \? 'ENTRADA BANCARIA' : nullable\(data\.categoria_nome\)/);
  assert.match(operations, /ehAporte \? 'APORTE CLIENTE' : nullable\(data\.grupo_categoria\)/);
  assert.match(operations, /data_pagamento, conta_bancaria_id, forma_pagamento/);
  assert.match(operations, /ehAporte \? dataEmissao : null, contaBancariaId, formaPagamento/);
});

test('extrato do dashboard retorna fornecedor, conta e valores do movimento Holding', () => {
  assert.match(dashboard, /mh\.fornecedor_id, COALESCE\(NULLIF\(TRIM\(mh\.fornecedor_nome\), ''\), NULLIF\(TRIM\(ff\.apelido\), ''\), ff\.nome_completo\) AS fornecedor_nome/);
  assert.match(dashboard, /LEFT JOIN fornecedores_favoritos ff ON ff\.id = mh\.fornecedor_id/);
  assert.match(dashboard, /contaBancaria: row\.conta_bancaria/);
  assert.match(dashboard, /fornecedor: row\.fornecedor_nome/);
});
