---
name: lancamentos-lote-d1-balanco
description: Lançar lotes mensais de despesas no D1 da Share Brasil (Financeiro Cotista) a partir de planilha/ZIP, com abastecimentos, ADM Share, rateios, anexos R2 e validação do balanço. Use quando a Suzy pedir para lançar/importar um lote de um mês/aeronave, conferir centro de custo, corrigir categorias/tipos de rateio em lote, subir anexos do ZIP para o R2 ou explicar/conferir a lógica do balanço do cotista.
---

# Lançamentos em lote no D1 + lógica do balanço

Importar um lote financeiro sem duplicar, sem ratear errado e sem quebrar o balanço. O lote entra como **despesa-pai única** com rateios por cotista; o balanço lê os rateios, não o Excel.

## Regras de ouro (não negociáveis)

1. **Nunca duplicar.** Antes de inserir, buscar o que já existe no D1 para a aeronave/período/documento. Item já lançado fica fora do lote novo e entra só na reconciliação da prévia.
2. **Idempotência sempre.** Usar `idempotency_key` estável por item (`lote-<aeronave>-<aaaamm>-<doc>-<cotista>` ou o padrão já usado no lote) e UUIDs determinísticos quando o gerador permitir. Rodar o SQL duas vezes não pode duplicar.
3. **Uma despesa = um lançamento-pai.** Mesmo quando cada cotista tem sua cota, gravar 1 `lancamentos` (SAIDA/CLIENTE) + N `rateio_despesas` (1 por cotista), todos apontando para o mesmo `lancamento_id`. Não criar 1 envio/lançamento por cotista para a mesma despesa nova.
4. **Percentuais fecham 100 e centavos fecham o total.** Ratear com maior resto (`distribuirCentavos`/`allocateCentsByPercentages` do kernel): `percentual_sociedade` + `percentual_uso` coerentes com o tipo, e `SUM(valor_rateado_centavos) = valor_total_centavos` do pai, centavo a centavo.
5. **Pagador único concentra o desembolso.** Se só um cotista pagou a despesa inteira: `pago_por` = esse cotista em **todas** as linhas do rateio, `pago_diretamente=1`, `valor_pago_real_centavos` = total **somente na linha dele** e `0` nas demais, `status='PAGO_DIRETAMENTE'` e `baixas_json` com a parcela real dele + parcelas zeradas `CONFIRMADO` nas outras cotas. É isso que faz o balanço creditar quem pagou sem duplicar pagamento.
6. **Cada um pagou sua parte:** sem pagador único no pai; cada rateio com seu próprio `pago_por`, `valor_pago_real_centavos` = sua cota e baixa correspondente.
7. **Data real manda.** Abastecimento: data da **comanda** em `abastecimentos`, `lancamentos` e rateio (não a data da planilha/NF se divergirem). Competência do balanço = `data_emissao` do rateio.
8. **Fornecedor e categoria corretos, sempre.** Salvar `fornecedor_id` (tabela certa) e `categoria_id`/`categoria_nome` + subcategorias no pai **e** nos rateios. Conferir duplicados antes de criar fornecedor novo.
9. **Não alterar valor/percentual/pagador/status** ao corrigir só categoria, tipo de rateio ou rótulo de exibição.
10. **Escrever em produção só com a prévia aprovada.** Primeiro prévia + manifesto; executar só após a Suzy confirmar itens duvidosos (incluir/excluir, par Share ou simples, anexo sobe ou não).

## Fluxo do lote

### 1. Inventariar a fonte

- Extrair ZIP/planilha para uma pasta de trabalho (ex.: `/home/ubuntu/<lote>/`): planilha dump, inventário de arquivos, texto de PDFs, `extraido/`.
- Montar a prévia item a item: documento, data real, valor, fornecedor, categoria/subcategoria, cotistas e percentuais, pagador, anexo correspondente.
- Reconciliar a prévia: `total planilha − já lançados + inclusões confirmadas = total do lote`. Divergência de centavos ou de item para a execução e pergunta.

### 2. Levantar o estado atual no D1 (read-only)

Consultar antes de qualquer INSERT:

- Aeronave e cotistas: `cotista_aeronave` (id por cotista, `cliente_id`/`socio_id`, percentuais de sociedade). **Nunca resolver cotista por nome** no balanço — resolver por ID/alias único.
- O que já foi lançado no período: `lancamentos` da aeronave, `rateio_despesas`, `abastecimentos`, envios/grupos legados. Marcar cada linha da planilha como `novo`, `já lançado` ou `duvidoso`.
- Fornecedores nas **3 tabelas**: `fornecedores_favoritos`, `fornecedores_combustivel`, `agenda_contatos_fornecedores`. Buscar por nome/CNPJ/documento e por apelido. Só criar se não existir em nenhuma; escolher a tabela pelo tipo (combustível → `fornecedores_combustivel`; geral → favoritos/agenda conforme o cadastro usado no sistema).
- Categorias cliente/share e subcategorias válidas (`categoriaClienteSubcategorias.ts` / tabelas de opções): confirmar `categoria_id`, nome exato e em qual `subcategoria_N` a subcategoria entra. Exemplos do lote GJM: HANGARAREM com `HANGAR FIXO MENSAL` / `SERVIÇOS DE RAMPA / DIARIA HANGAR`; ASSINATURAS com `STARLINK` na `subcategoria_4`; TRIPULANTES com `TRIPULAÇÃO CLIENTE`.

### 3. Decidir o modelo de cada item

| Caso | Modelo |
|---|---|
| Despesa direta do cliente (hangar, taxas, manutenção, compras, tripulantes) | 1 `lancamentos` SAIDA/CLIENTE + rateios por cotista |
| ADM Share Brasil / despesa com par Share | Primeiro em `lancamentos`: SAIDA/SHARE (receita Share) + ENTRADA/SHARE (reembolso) + SAIDA/CLIENTE; **depois** `rateio_despesas` sobre a saída cliente. Seguir o padrão do kernel (`FinanceiroKernel.ts`, par recibo/reembolso) e um exemplo real já lançado |
| Abastecimento | 1 linha em `abastecimentos` + `lancamentos` com `abastecimentos_id` = abastecimento.id, `origem_tipo='ABASTECIMENTO'`, `origem_id` = abastecimento.id + rateios |
| Relatório de viagem com fluxo Share/cliente | Só criar o par Share se a Suzy confirmar; sem arquivo/confirmação, tratar como despesa cliente simples e registrar a pendência |
| Voo de empréstimo | Ver regra EXTRA abaixo; não usar para despesa normal |

### 4. Tipos de rateio — conceito antes do código

- `FIXO`: despesa fixa/mensal rateada por percentual de sociedade ou terços definidos.
- `VARIAVEL_POR_VOO` / `VARIAVEL_POR_HORA` / `VARIAVEL_POR_USO`: conforme a base da planilha (uso real, horas, voo). Percentuais de uso podem ser bem específicos (ex.: DECEA translado 61,40/35,25/3,35) — copiar exatamente e fechar 100.
- `EXTRA` = `VOO_EMPRESTIMO` no sistema (front e kernel normalizam `EXTRA → VOO_EMPRESTIMO`). **Só** para voo de empréstimo: um cotista usa a aeronave de outro(s), combustível/taxas são 100% de quem voou, com uso e tomador/cedente registrados; o valor aparece no balanço como uso, sem ratear entre os cotistas originais. Despesa normal copiada do Excel **nunca** entra como EXTRA só porque a planilha diz “extra” — nesse caso é `FIXO` (ou o tipo variável correto).
- Pagador direto ≠ tipo de rateio. Pagador único muda `pago_por`/`valor_pago_real_centavos`/`baixas_json`, não o tipo.

### 5. Gerar e executar o SQL

- Gerar script SQL completo e revisável (`lote-<aeronave>.sql`) a partir de um gerador/manifesto, com `INSERT OR IGNORE`/chave de idempotência. Ordem: fornecedores novos → `abastecimentos` → `lancamentos` (par Share quando houver) → `rateio_despesas` → anexos/vínculos.
- Conferir no SQL gerado: ids determinísticos, datas reais, `fornecedor_id`, categoria/subcategorias iguais no pai e nos rateios, soma dos rateios = total, `pago_por` correto em todas as linhas quando pagador único.
- Executar em produção via ferramenta D1 disponível na sessão (MCP `cloudflare-worker-bindings`/`d1_database_query` ou wrangler autenticado). Wrangler local sem token **não** escreve em produção — não insistir; usar o MCP.
- Registrar logs de execução e o relatório do lote na pasta de trabalho.

### 6. Anexos R2 (quando a Suzy pedir)

- Bucket `share`; chave no padrão já usado: `nf-boletos-clients/<cliente_id>/<timestamp-uuid>-<nome-sanitizado>`.
- Upload via API Cloudflare (PUT object) pelo MCP `cloudflare/execute` quando não houver token wrangler; a rota autenticada `POST /api/financeiro/envios-pagamento/anexos` exige usuário logado.
- Vincular em `lancamentos`/`abastecimentos` (`url_*`, `anexos_json`) e, quando a tela montar documentos por rateio, também no rateio correspondente. URL exibida: `/api/financeiro/envios-pagamento/anexos/arquivo?key=...`.
- Conferir contagem: anexos enviados = anexos vinculados; nenhum lançamento do lote com anexo órfão ou URL quebrada.

### 7. Validar antes de entregar

Rodar as consultas de `references/checks-validacao.md` e só entregar com tudo verde:

- Contagens por tabela/mês/categoria batem com a prévia aprovada.
- Nenhum lançamento cliente sem rateio; nenhum pai com soma de rateios ≠ total.
- Abastecimentos com `origem_id`/`abastecimentos_id` corretos e data da comanda.
- Fornecedor e categoria corretos no pai e nos rateios.
- Pagador único: total concentrado só na linha dele; balanço credita ele uma única vez.
- Sem duplicidade por documento/valor/data e sem `EXTRA` indevido.

## Lógica do balanço (como o sistema lê o lote)

O balanço **não lê a planilha nem o lançamento-pai como despesa**. Ele lê os **rateios** (`vw_balanco_rateios` + parcelas de baixa), por competência = `data_emissao` do rateio:

- **Devido por cotista:** soma de `valor_rateado_centavos` dos rateios ativos (status ≠ CANCELADO/ESTORNO) do participante. É a cota que cada um deve, independente de quem pagou.
- **Pago por cotista:** soma do que ele efetivamente desembolsou. A fonte principal é o detalhamento de parcelas (`baixas_json`/parcelas confirmadas) quando ele fecha com `valor_pago_real_centavos` e não contradiz `pago_por`; sem detalhamento válido, usa o resumo do rateio (`pago_diretamente` + `valor_pago_real_centavos` + `pago_por` + `data_pagamento`), respeitando o corte por data.
- **Saldo:** `pago − devido` (+ em aberto atribuído ao responsável, quando houver `responsavel_conta_id` único). Positivo = credor (pagou mais do que devia); negativo = devedor.
- **Cobertura/matriz:** dentro de cada despesa (grupo mesma origem), o pagamento de um cotista cobre primeiro as cotas identificadas; o excedente de baixa integral legada cobre as demais cotas da mesma despesa. Daí sai `matrizBruta[pagador][beneficiário]`.
- **Compensação/acerto:** líquida bilateral por par de cotistas (`matrizBruta[a][b] − matrizBruta[b][a]`), no mesmo espírito do “ANÁL. BAL” do Excel. O acerto sugerido é quem deve para quem, já líquido.
- **Avisos bloqueantes:** mesma despesa repetida para o cotista, rateio sem origem (`SEM_VINCULO`), pagamento sem cotista identificável no mesmo domínio, pagamento maior que o custo, ajuste incompatível. Se aparecer aviso, corrigir a origem/pagador antes de fechar o mês — não “ajustar” o número na mão.
- **Consolidação de exibição:** o dashboard agrupa os rateios do mesmo `lancamento_id` em **uma linha** com os percentuais de cada cotista (total e pago-por são somas das cotas). Lançamento-pai **com** rateios não aparece sozinho (`buildLancamentoSemRateioPredicate`) para não contar duas vezes. Grupos legados (1 envio por cotista) são só exibição; a baixa continua rateio a rateio.
- **Holding:** rateios `rateio_hold` e movimentos de holding seguem o mesmo princípio em domínio próprio; pagamento de holding não vira pagamento pessoal de sócio, e aporte é a contribuição pessoal.

Implicação prática para o lote: se o balanço “mostrou só um cotista”, “pagou em dobro” ou “faltou baixar os outros”, o erro quase sempre está em `pago_por`/`valor_pago_real_centavos`/`baixas_json` ou em lançamento-pai duplicado com rateio — corrigir a origem, nunca compensar com ajuste até entender a causa.

## Rótulo de exibição da categoria (regra já implementada)

- Categoria de hangaragem (`HANGARAREM`/`HANGARAGEM`): exibir **só a subcategoria** (ex.: `HANGAR FIXO MENSAL`, `SERVIÇOS DE RAMPA / DIARIA HANGAR`).
- Categoria `ASSINATURAS`: exibir `ASSINATURAS/<subcategoria>` (ex.: `ASSINATURAS/STARLINK`).
- Backend retorna `categoriaExibicao`; frontend usa esse campo com fallback local pela mesma regra. O campo `categoria` cru permanece para edição.

## Recursos

- `references/checks-validacao.md` — consultas de conferência (contagens, somas, duplicidade, pagador único, abastecimentos, categorias/tipos).
- `references/modelos-lancamento.md` — modelos de INSERT por caso (direta, par ADM Share, abastecimento, pagador único) e campos obrigatórios.
- `scripts/rateio_centavos.py` — rateio em centavos por maior resto, igual ao kernel, para gerar `valor_rateado_centavos` sem divergência de 1 centavo.

## Entrega

Responder em português com: total do lote por mês/categoria, contagens (abastecimentos/lançamentos/rateios), o que ficou de fora e por quê, pendências que dependem de decisão da Suzy e onde estão prévia/manifesto/SQL/relatório. Commit/PR/deploy só com pedido expresso.
