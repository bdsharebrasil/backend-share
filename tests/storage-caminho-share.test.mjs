import test from 'node:test';
import assert from 'node:assert/strict';
import { getShareBrasilObject } from '../src/lib/storage.ts';

function bucketCom(objetos) {
  const chamadas = [];
  return {
    chamadas,
    async get(key) {
      chamadas.push(key);
      return objetos[key] ?? null;
    },
  };
}

test('encontra objeto na chave correta do bucket share, sem prefixo share/', async () => {
  const bucket = bucketCom({ 'nf-boletos-clients/u1/arquivo.pdf': { ok: 1 } });
  const objeto = await getShareBrasilObject(bucket, 'nf-boletos-clients/u1/arquivo.pdf');
  assert.deepEqual(objeto, { ok: 1 });
  assert.deepEqual(bucket.chamadas, ['nf-boletos-clients/u1/arquivo.pdf']);
});

test('chave legada com prefixo share/ cai para a chave correta (migração R2)', async () => {
  const bucket = bucketCom({ 'recibos/demonstrativos/r1.pdf': { ok: 2 } });
  const objeto = await getShareBrasilObject(bucket, 'share/recibos/demonstrativos/r1.pdf');
  assert.deepEqual(objeto, { ok: 2 });
  assert.deepEqual(bucket.chamadas, [
    'share/recibos/demonstrativos/r1.pdf',
    'recibos/demonstrativos/r1.pdf',
  ]);
});

test('chave nova ainda encontra objeto legado que ficou com prefixo share/', async () => {
  const bucket = bucketCom({ 'share/lancamento/l1/antigo.pdf': { ok: 3 } });
  const objeto = await getShareBrasilObject(bucket, 'lancamento/l1/antigo.pdf');
  assert.deepEqual(objeto, { ok: 3 });
  assert.deepEqual(bucket.chamadas, [
    'lancamento/l1/antigo.pdf',
    'share/lancamento/l1/antigo.pdf',
  ]);
});

test('retorna null quando o objeto não existe em nenhuma das chaves', async () => {
  const bucket = bucketCom({});
  assert.equal(await getShareBrasilObject(bucket, 'nao/existe.pdf'), null);
  assert.deepEqual(bucket.chamadas, ['nao/existe.pdf', 'share/nao/existe.pdf']);
});

test('chave vazia não consulta o bucket', async () => {
  const bucket = bucketCom({});
  assert.equal(await getShareBrasilObject(bucket, ''), null);
  assert.deepEqual(bucket.chamadas, []);
});
