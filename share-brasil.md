# Share Brasil: administração de cotas de aeronaves

## O que é a Share Brasil

A Share Brasil é uma administradora de cotas de aeronaves. Ela organiza a propriedade fracionada de aviões: vários cotistas dividem a aeronave, e a Share cuida da gestão operacional e financeira desse uso compartilhado.

Ninguém compra o avião inteiro. Cada pessoa compra uma fração, chamada **cota** (por isso o nome **cotista**), e usa o avião na proporção do que tem.

A Share cuida da manutenção, dos voos, das despesas e de tudo o que o avião precisa para funcionar, e depois divide cada custo entre os cotistas de acordo com a participação de cada um.

## Visão geral do sistema de gestão

- **Operacional:** registro de voos, manutenção e agenda de tripulação.
- **Financeiro:** notas fiscais, abastecimento, pagamentos e reembolsos.
- **Rateio:** ponto central do sistema. Reparte cada despesa entre os cotistas conforme a cota de cada um.

O cotista recebe o fechamento mensal com o balanço da sua parte, na tela, em PDF e por e-mail.

## Balanço do cotista

O balanço é o resumo financeiro que mostra quanto um cotista deve ou tem a receber de uma aeronave em um período, geralmente um mês.

1. Ao longo do mês entram as despesas da aeronave (combustível, manutenção, taxas, hangar e outras).
2. Cada despesa passa pelo rateio, que calcula a parte de cada cotista conforme a cota.
3. O balanço apresenta o total que cabe ao cotista, descontando o que ele já pagou e considerando créditos, como reembolsos ou valores que a Share adiantou.
4. O resultado é um saldo: **valor a pagar**, se o cotista ainda deve, ou **valor a favor**, se pagou a mais ou tem algo a receber.

O balanço fica disponível na tela e sai em PDF, documento enviado ao cliente no fechamento do período. Assim, o cotista pode conferir cada lançamento e entender de onde veio o número final.

## Módulos

### Operação das aeronaves

- **Diário de bordo:** registra os voos com horímetro e células de cada aeronave.
- **Controle de Troca e Manutenção (CTM):** acompanha a manutenção por categoria, com status atual e previsão futura.
- **Plano de voo:** traz dados do ROTAER e do AISWEB, abastecimento por aeródromo e checklist pós-plano.
- **Tripulação:** escala em calendário, monitoramento de voos e controle de habilitações.

### Finanças da Share

- Caixa da empresa, contas a pagar e a receber.
- Emissão de notas fiscais de saída e recibos de administração.
- Pagamento de salários.
- Controle de reembolsos de despesas feitas pela Share e cobradas do cliente.
- Caixa próprio da holding, separado do restante.
- Formulários para abastecimento e despesas de viagem.
- Relatório de viagem em PDF, com os comprovantes anexados.
- Rotina com IA que lê demonstrativos de tarifas da INFRAERO e do DECEA e os transforma em dados estruturados.

### Área do cotista

- Balanço mensal.
- Perfil individual com horas voadas, gastos por categoria, aeroportos mais visitados, custo fixo e variável e comparativos mensais.
- E-mails (notas, recibos e fechamentos) com padrão visual único.

### Funções de apoio

- Mensageria interna entre usuários.
- Cadastro de fornecedores favoritos e de contas bancárias.
- Configuração das categorias de despesa de cada caixa.

## Coordenação de voo

1. **Solicitação:** o cliente pede o voo pelo portal (ou a equipe cadastra internamente), com origem, destino, passageiros, data e horário desejados.
2. **Verificação de disponibilidade:** o sistema confere datas bloqueadas, a agenda da aeronave e da tripulação e as habilitações exigidas para a rota.
3. **Aprovação e confirmação:** o voo ganha número e um ciclo de voo vinculado, e o cliente e a tripulação são avisados.
4. **Planejamento:** com base no plano de voo, o sistema sugere nível, velocidade e tempo estimado, prevê o abastecimento por aeródromo e gera a checklist pré-voo.
5. **Execução:** registram-se os horários reais (acionamento, decolagem, pouso e corte), que alimentam o diário de bordo e os horímetros.
6. **Pós-voo:** a checklist pós-plano é fechada, o abastecimento é lançado e a despesa segue para o rateio e o balanço do cotista. Manutenções geradas pelo voo vão para o CTM.

## Integrações e regras

- Ligação entre a solicitação confirmada, a escala de tripulação e a disponibilidade da aeronave, para evitar conflitos.
- Integração entre plano de voo, checklist e diário de bordo, para comparar os dados planejados com os reais.
- Regra de jornada e pernoite aplicada de forma uniforme no sistema.
