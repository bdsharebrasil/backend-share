import test from 'node:test'
import assert from 'node:assert/strict'
import { categoriasRelatorioViagem } from '../src/financeiro/balancoOperacional.ts'
test('agrega itens reais em centavos e preserva categorias', () => {
 assert.deepEqual(categoriasRelatorioViagem(JSON.stringify([{categoria:'Hospedagem',valor:120.15},{categoria:'HOSPEDAGEM',valor:20.25},{categoria:'Alimentação',valor:30},{categoria:'Transporte',valor:50}])), {Hospedagem:14040,Alimentação:3000,Transporte:5000})
 assert.equal(categoriasRelatorioViagem(null),null)
 assert.equal(categoriasRelatorioViagem('invalido'),null)
 assert.equal(categoriasRelatorioViagem([{categoria:'Outros',valor:'erro'}]),null)
})