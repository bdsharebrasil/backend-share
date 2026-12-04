import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { planejarMigracao, planejarCorrecaoGatilhos } from '../scripts/migrar-baixas-rateio.mjs'

function banco() {
  const banco = new DatabaseSync(':memory:')
  for (const tabela of ['rateio_despesas', 'rateio_hold']) {
    banco.exec(`CREATE TABLE ${tabela}(id TEXT PRIMARY KEY, valor_pago_real_centavos INTEGER, atualizado_em TEXT);
      INSERT INTO ${tabela} VALUES ('r', 50, NULL);`)
  }
  for (const antiga of ['rateio_pagamentos', 'rateio_hold_pagamentos']) {
    banco.exec(`CREATE TABLE ${antiga}(id TEXT PRIMARY KEY, rateio_id TEXT, valor_centavos INTEGER, status TEXT, comprovante_url TEXT, recibo_id TEXT);
      INSERT INTO ${antiga} VALUES ('p','r',50,'CONFIRMADO','pix.pdf','rec'),
        ('q','r',20,'PENDENTE',NULL,NULL), ('e','r',30,'ESTORNADO',NULL,NULL);`)
  }
  const executar = remover => {
    const sql = planejarMigracao(q => banco.prepare(q).all(), remover)
    banco.exec('BEGIN')
    try { banco.exec(sql); banco.exec('COMMIT') }
    catch (e) { banco.exec('ROLLBACK'); throw e }
  }
  return { banco, executar }
}

test('migra os dois domínios, acompanha o Worker anterior e confere cada coluna antes de remover', () => {
  const { banco: db, executar } = banco()
  db.exec(`CREATE TRIGGER trg_rateio_pagamentos_ai_recalcula AFTER INSERT ON rateio_pagamentos BEGIN
    UPDATE rateio_despesas SET valor_pago_real_centavos = (SELECT SUM(valor_centavos) FROM rateio_pagamentos WHERE status='CONFIRMADO') WHERE id=NEW.rateio_id; END;`)
  executar(false)
  executar(false)
  db.exec(`UPDATE rateio_pagamentos SET status='CANCELADO' WHERE id='q';
    UPDATE rateio_despesas SET baixas_json=json_insert(baixas_json,'$[#]',json('{"id":"novo","status":"CONFIRMADO","valor_centavos":5}'));
    INSERT INTO rateio_pagamentos VALUES ('posterior','r',10,'CONFIRMADO',NULL,NULL);
    DELETE FROM rateio_hold_pagamentos WHERE id='q';`)
  assert.equal(db.prepare('SELECT valor_pago_real_centavos AS total FROM rateio_despesas').get().total, 65)
  executar(true)
  executar(true)
  const parcelas = t => JSON.parse(db.prepare(`SELECT baixas_json FROM ${t}`).get().baixas_json)
  assert.equal(parcelas('rateio_despesas').length, 5)
  assert.equal(parcelas('rateio_hold').length, 2)
  assert.equal(parcelas('rateio_despesas').find(p => p.id === 'q').status, 'CANCELADO')
  assert.equal(parcelas('rateio_hold').find(p => p.id === 'p').recibo_id, 'rec')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE '%pagamentos'").get().n, 0)
})

test('uma divergência na holding reverte inclusive a exclusão da tabela de clientes', () => {
  const { banco: db, executar } = banco()
  executar(false)
  db.exec("UPDATE rateio_hold SET baixas_json = json_set(baixas_json,'$[0].comprovante_url','outro.pdf')")
  assert.throws(() => executar(true))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rateio_pagamentos').get().n, 3)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rateio_hold_pagamentos').get().n, 3)
})

test('a migração recusa órfãos e a limpeza recusa dependências externas', () => {
  const { banco: db, executar } = banco()
  db.exec("UPDATE rateio_pagamentos SET rateio_id='orfao' WHERE id='p'")
  assert.throws(() => executar(false))
  db.exec("UPDATE rateio_pagamentos SET rateio_id='r' WHERE id='p'")
  executar(false)
  db.exec('CREATE TABLE dependente(id TEXT REFERENCES rateio_pagamentos(id))')
  assert.throws(() => executar(true))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rateio_pagamentos').get().n, 3)
})

test('ambiente sem tabelas antigas recebe apenas as duas colunas de rateio', () => {
  const { banco: db, executar } = banco()
  db.exec('DROP TABLE rateio_pagamentos; DROP TABLE rateio_hold_pagamentos;')
  executar(false)
  executar(true)
  assert.equal(db.prepare('SELECT baixas_json FROM rateio_despesas').get().baixas_json, '[]')
})

test('exclusão volta a funcionar quando a tabela antiga foi removida antes do gatilho de transição', () => {
  const { banco: db, executar } = banco()
  try {
    executar(false)
    db.exec('DROP TABLE rateio_pagamentos; DROP TABLE rateio_hold_pagamentos;')
    assert.throws(() => db.exec("DELETE FROM rateio_hold WHERE id='r'"), /no such table.*rateio_hold_pagamentos/)
    const historico = db.prepare('SELECT baixas_json FROM rateio_hold').get().baixas_json
    executar(false)
    executar(true)
    assert.equal(db.prepare('SELECT baixas_json FROM rateio_hold').get().baixas_json, historico)
    assert.doesNotThrow(() => db.exec("DELETE FROM rateio_hold WHERE id='r'; DELETE FROM rateio_despesas WHERE id='r';"))
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('rateio_pagamentos','rateio_hold_pagamentos')").get().n, 0)
  } finally { db.close() }
})

test('reparo isolado preserva as linhas e o histórico, sem criar tabelas ou alterar gatilhos válidos', () => {
  const { banco: db, executar } = banco()
  try {
    executar(false)
    const consultar = q => db.prepare(q).all()
    // A ponte continua necessária enquanto a tabela antiga existe.
    assert.equal(planejarCorrecaoGatilhos(consultar), '')
    db.exec('DROP TABLE rateio_hold_pagamentos;')
    db.exec(`CREATE TRIGGER auditoria_rateio_hold AFTER UPDATE ON rateio_hold
      BEGIN SELECT NEW.id; END;`)
    const antes = consultar('SELECT * FROM rateio_hold')
    const tabelas = consultar("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    db.exec(planejarCorrecaoGatilhos(consultar))
    assert.deepEqual(consultar('SELECT * FROM rateio_hold'), antes)
    assert.deepEqual(consultar("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"), tabelas)
    assert.equal(planejarCorrecaoGatilhos(consultar), '')
    assert.equal(consultar("SELECT name FROM sqlite_master WHERE type='trigger' AND name='auditoria_rateio_hold'").length, 1)
    assert.equal(consultar("SELECT name FROM sqlite_master WHERE type='trigger' AND name='transicao_rateio_pagamentos_rateio'").length, 1)
  } finally { db.close() }
})

test('reparo recusa gatilhos desconhecidos ou pontes modificadas que tenham outras regras', () => {
  for (const nome of ['regra_personalizada', 'transicao_rateio_hold_pagamentos_rateio']) {
    const { banco: db, executar } = banco()
    try {
      executar(false)
      db.exec(`DROP TABLE rateio_hold_pagamentos;
        DROP TRIGGER transicao_rateio_hold_pagamentos_rateio;
        CREATE TRIGGER ${nome} BEFORE DELETE ON rateio_hold BEGIN
          DELETE FROM rateio_hold_pagamentos WHERE rateio_id=OLD.id;
          SELECT RAISE(ABORT, 'regra adicional'); END;`)
      assert.throws(() => planejarCorrecaoGatilhos(q => db.prepare(q).all()), /exige revisão/)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n, 1)
      assert.equal(db.prepare(`SELECT name FROM sqlite_master WHERE name='${nome}'`).all().length, 1)
    } finally { db.close() }
  }
})

test('três parcelas em aberto podem ser excluídas após o reparo sem afetar outra despesa paga', () => {
  const { banco: db, executar } = banco()
  try {
    executar(false)
    db.exec(`INSERT INTO rateio_hold (id, valor_pago_real_centavos, baixas_json) VALUES
      ('aberto-1', 0, '[]'), ('aberto-2', 0, '[]'), ('aberto-3', 0, '[]');
      DROP TABLE rateio_hold_pagamentos;`)
    const pago = db.prepare("SELECT * FROM rateio_hold WHERE id='r'").get()
    db.exec(planejarCorrecaoGatilhos(q => db.prepare(q).all()))
    db.prepare('DELETE FROM rateio_hold WHERE id IN (?, ?, ?)').run('aberto-1', 'aberto-2', 'aberto-3')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rateio_hold').get().n, 1)
    assert.deepEqual(db.prepare("SELECT * FROM rateio_hold WHERE id='r'").get(), pago)
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  } finally { db.close() }
})
