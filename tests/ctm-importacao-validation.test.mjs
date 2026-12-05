import { campoNumerico, campoSaldoComSinal, modulos, opcoesDoModulo } from '../src/lib/ctmCoordenacao.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizarDadosImportacao, validarEventoComponente, resumoImportacao, linhaImportacao } from '../src/lib/ctmImportacao.ts'

test('normalização MICCA mantém null e aceita campos parser sem acento',()=>{
 const dados=normalizarDadosImportacao('componentes',{numero_fonte:'MICCA-7',nome:'Rotor',data_instalada:'2022-01-01',numero_da_peca:null,tsn:0,intervalo_horas_tbo_tlv:100,horas_restantes:null})
 assert.equal(dados.numero_da_peca,null);assert.equal(dados.numero_fonte,'MICCA-7');assert.equal(dados.tsn,0);assert.equal(dados.horas_restantes,null)
})
test('cada linha MICCA é um limite operacional próprio; números físicos repetidos não a fundem',()=>{
 const a=normalizarDadosImportacao('limites_micca',{numero_fonte:'541',nome:'LEFT ENGINE',numero_da_peca:'PN-1',numero_de_serie:'SN-1',intervalo_horas_tbo_tlv:100,horas_vencimento:5100,horas_restantes:null,status:null})
 const b=normalizarDadosImportacao('limites_micca',{numero_fonte:'542',nome:'RIGHT ENGINE',numero_da_peca:'PN-1',numero_de_serie:'SN-1',intervalo_horas_tbo_tlv:200,horas_vencimento:5200,horas_restantes:-3})
 assert.notEqual(a.numero_fonte,b.numero_fonte);assert.equal(a.numero_de_serie,b.numero_de_serie);assert.equal(a.intervalo_horas_tbo_tlv,100);assert.equal(b.intervalo_horas_tbo_tlv,200);assert.equal(a.horas_restantes,null);assert.equal(b.horas_restantes,-3);assert.equal(a.componente_id,undefined)
 assert.throws(()=>normalizarDadosImportacao('limites_micca',{nome:'Sem número'}),/requer número de origem/)
 assert.throws(()=>normalizarDadosImportacao('limites_micca',{numero_fonte:'543',nome:'Rotor',status:'ok'}),/status do limite MICCA inválido/)
 assert.deepEqual(modulos.limites_micca.obrigatorios,['numero_fonte','nome'])
 assert.deepEqual(opcoesDoModulo('limites_micca','status'),['pendente','prevista','em_andamento','concluida','cancelada','nao_aplicavel'])
})
test('MICCA aceita componente sem data instalada e mantém status operacional ausente como null',()=>{
 const d=normalizarDadosImportacao('componentes',{nome:'Conjunto',data_leitura:'2026-12-04',horas_restantes:-2});
 assert.equal(d.data_instalada,undefined);assert.equal(d.status,null);assert.equal(d.horas_restantes,-2)
})
test('somente saldos com sinal aceitam negativos e ausência não vira zero nem exige data de instalação',()=>{
 const d=normalizarDadosImportacao('componentes',{nome:'Componente sem histórico',horas_restantes:-1});
 assert.equal(d.status,null);assert.equal(d.horas_de_vida_atuais,null);assert.equal(d.ciclos_de_vida_atuais,null)
 assert.throws(()=>normalizarDadosImportacao('inspecoes',{numero:'1',horas_atual:-1}),/valor numérico inválido/)
 assert.throws(()=>normalizarDadosImportacao('inspecoes',{numero:'1',horas_inspecao_prevista:-1}),/valor numérico inválido/)
 assert.equal(normalizarDadosImportacao('inspecoes',{numero:'1',horas_disponiveis:-1,dias_disponiveis:-2}).horas_disponiveis,-1)
 assert.equal(campoSaldoComSinal('dias_disponiveis'),true);assert.equal(campoNumerico('dias_disponiveis'),true)
 assert.deepEqual(modulos.componentes.obrigatorios,['nome'])
})
test('normalização rejeita chave não permitida, datas impossíveis e contadores negativos',()=>{
 assert.throws(()=>normalizarDadosImportacao('componentes',{nome:'x',data_instalada:'2025-02-30'}),/data inválida/)
 assert.throws(()=>normalizarDadosImportacao('componentes',{nome:'x',data_instalada:'2025-01-01',qualquer_coisa:'x'}),/campo não permitido/)
 assert.throws(()=>normalizarDadosImportacao('inspecoes',{numero:'1',intervalo_horas:-1}),/valor numérico inválido/)
})
test('valida inspeções, discrepâncias e linhas estatísticas como staging JSON',()=>{
 assert.equal(normalizarDadosImportacao('inspecoes',{numero:'A',horas_disponiveis:2}).horas_disponiveis,2)
 assert.throws(()=>normalizarDadosImportacao('discrepancias',{numero:'D'}),/requer número, descrição/)
 assert.deepEqual(normalizarDadosImportacao('estatistica',{total:161,valor:null}),{total:161,valor:null});
 assert.equal(JSON.stringify(normalizarDadosImportacao('estatistica',{conteudo_bruto:'x'.repeat(25000)})).length>20000,true)
})
test('evento de componente valida data, campos permitidos e contadores',()=>{
 const e=validarEventoComponente({tipo:'instalação',data_evento:'2026-12-01',horas:12.5,pousos:8,descricao:'Registro'})
 assert.equal(e.horas,12.5);assert.equal(e.pousos,8);assert.equal(e.tipo,'instalacao')
 assert.throws(()=>validarEventoComponente({tipo:'instalação',data_evento:'2026-02-30'}),/data_evento válidos/)
 assert.throws(()=>validarEventoComponente({tipo:'instalação',data_evento:'2026-12-01',surpresa:true}),/campo de evento não permitido/)
 assert.throws(()=>validarEventoComponente({tipo:'instalação',data_evento:'2026-12-01',pousos:-1}),/contador inválido/)
})

test('contrato da API transforma estado, JSON de staging e avisos em propriedades legíveis',()=>{
 const lote=resumoImportacao({id:'l1',estado:'revisao',nome_arquivo:'x.pdf'});
 assert.equal(lote.status,'revisao');assert.equal('estado' in lote,false);
 const linha=linhaImportacao({id:'r1',dados_json:'{"nome":"Rotor"}',avisos_extracao_json:'["data ilegível"]',status:'pendente'});
 assert.deepEqual(linha.dados,{nome:'Rotor'});assert.deepEqual(linha.avisos_extracao,['data ilegível']);assert.equal('dados_json' in linha,false)
})

test('opções de edição são específicas por módulo',()=>{
 assert.deepEqual(opcoesDoModulo('diretrizes','tipo'),['AD','SB']);
 assert.deepEqual(opcoesDoModulo('inspecoes','status'),['pendente','prevista','em_andamento','concluida','cancelada']);
 assert.deepEqual(opcoesDoModulo('discrepancias','status'),['pendente','aberta','em_andamento','resolvida','cancelada']);
 assert.deepEqual(opcoesDoModulo('componentes','status'),['vencido','urgente','atencao','ok']);
 assert.equal(opcoesDoModulo('inspecoes','tipo'),undefined);assert.equal(opcoesDoModulo('discrepancias','tipo'),undefined)
})
