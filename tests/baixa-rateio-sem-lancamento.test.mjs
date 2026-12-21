import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { contextoBaixaCotista } from '../src/financeiro/FinanceiroKernel.ts';

const kernel = await readFile(new URL('../src/financeiro/FinanceiroKernel.ts', import.meta.url), 'utf8');
const contexto = kernel.slice(
  kernel.indexOf('export async function contextoBaixaCotista('),
  kernel.indexOf('export async function pagamentosContextoBaixa(', kernel.indexOf('export async function contextoBaixaCotista(')),
);
const consultaRecebiveis = kernel.slice(
  kernel.indexOf('async function contasReceberVinculadas('),
  kernel.indexOf('export async function contextoBaixaCotista('),
);

function bancoContexto(rateio) {
  const consultas = [];
  return {
    consultas,
    prepare(sql) {
      consultas.push(sql);
      return {
        all: async () => ({ results: [] }),
        bind(...values) {
          return {
            first: async () => {
              if (sql.includes('FROM rateio_despesas WHERE id = ?')) return values[0] === rateio.id ? rateio : null;
              if (sql.includes('FROM lancamentos WHERE id = ?')) return null;
              throw new Error(`Consulta first não simulada: ${sql}`);
            },
            all: async () => {
              if (sql.includes('FROM contas_areceber')) return { results: [] };
              if (sql.includes('FROM rateio_despesas WHERE lancamento_id = ?')) return { results: [rateio] };
              throw new Error(`Consulta all não simulada: ${sql}`);
            },
          };
        },
      };
    },
  };
}

test('rateio legado sem lançamento e sem recebível é pagamento direto, usando os dados do rateio', async () => {
  const rateio = {
    id: 'rateio-cliente-1', lancamento_id: 'referencia-legada-1', cotista_id: 'cotista-1',
    aeronave_id: 'aeronave-1', status: 'EM_ABERTO', valor_rateado_centavos: 350000,
    valor_pago_real_centavos: 0, descricao_despesa: 'Despesa do cliente', fornecedor: 'Fornecedor legado',
    categoria_nome: 'Manutenção', subcategoria_1: 'Motor', tipo_rateio: 'VARIAVEL',
  };
  const db = bancoContexto(rateio);
  const resultado = await contextoBaixaCotista(db, rateio.id);
  assert.equal(resultado.natureza, 'PAGAMENTO_DIRETO');
  assert.equal(resultado.conta_id, null);
  assert.equal(resultado.lancamento.id, rateio.lancamento_id);
  assert.equal(resultado.lancamento.descricao, rateio.descricao_despesa);
  assert.equal(resultado.lancamento.fornecedor, rateio.fornecedor);
  assert.deepEqual(resultado.rateios, [rateio]);
  assert.equal(db.consultas.some(sql => sql.includes('envio_despesas')), false);
});

test('consulta de contexto não usa envio_despesas como fonte de classificação ou detalhes', () => {
  assert.doesNotMatch(contexto, /FROM envio_despesas/);
  assert.match(contexto, /contasReceberVinculadas/);
  assert.match(consultaRecebiveis, /FROM contas_areceber/);
  assert.match(contexto, /natureza: 'PAGAMENTO_DIRETO'/);
  assert.match(contexto, /natureza: 'RECEBIMENTO_SHARE'/);
});

test('baixa direta legada ainda finaliza envio quando a operação antiga contém envio_id', () => {
  const baixaDireta = kernel.slice(
    kernel.indexOf('export async function settleCotista('),
    kernel.indexOf('function receiptReplayMatches(', kernel.indexOf('export async function settleCotista(')),
  );
  assert.match(baixaDireta, /updateStatement\(db, schema, tabela/);
  assert.match(baixaDireta, /const envioLancamentoId = nullableText\(initial\.envio_lancamento_id\) \?\? envioId/);
});
