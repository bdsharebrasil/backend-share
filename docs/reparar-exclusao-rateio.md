# Exclusão de rateio bloqueada por tabela antiga de pagamentos

Ao remover manualmente `rateio_hold_pagamentos` ou `rateio_pagamentos`, o
SQLite mantém o gatilho `transicao_*_rateio` porque ele pertence à tabela
`rateio_hold` ou `rateio_despesas`. A exclusão passa a falhar com
`no such table: main.rateio_hold_pagamentos` (ou `rateio_pagamentos`).

Para reparar o banco D1 `bd_sharebrasil`, com acesso autenticado ao Cloudflare:

```sh
node scripts/migrar-baixas-rateio.mjs reparar-gatilhos --remote
```

Esse modo consulta o schema real e remove somente a ponte conhecida de
transição quando a tabela de pagamentos correspondente está ausente. Não
cria tabelas, não altera colunas, não exclui rateios, não modifica pagamentos
ou `baixas_json` e não desativa chaves estrangeiras. Pode ser executado novamente.
Se houver outra regra referenciando o legado, ou se a ponte conhecida tiver
sido modificada, o comando interrompe antes de executar qualquer alteração e
informa o nome do gatilho que exige revisão.

Depois do reparo, a exclusão segue o fluxo normal do sistema e suas demais
validações. A correção do script também se aplica aos modos `preparar` e
`remover-legado`, para não deixar o gatilho órfão em migrações futuras.

Para conferir o resultado no console D1 (consulta somente leitura):

```sql
SELECT name, tbl_name, sql FROM sqlite_master
WHERE type = 'trigger'
  AND (instr(lower(sql), 'rateio_hold_pagamentos') > 0
    OR instr(lower(sql), 'rateio_pagamentos') > 0);
```

Gatilhos de uma tabela antiga que ainda exista são preservados. O reparo não
substitui a conciliação necessária antes de remover uma tabela com histórico.
