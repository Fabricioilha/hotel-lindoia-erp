# Alterações operacionais — 24/10/2026

Implementação local. Nenhum dado real foi corrigido, excluído ou migrado e nenhuma publicação foi feita nesta revisão.

## Comportamento dos 11 itens

1. O funcionário pode abrir as opções de um quarto ocupado e usar **Liberar quarto para limpeza / checkout**. A confirmação consulta o servidor, verifica pendências e encerra a hospedagem. O quarto passa a aguardar limpeza; não é marcado como limpo automaticamente.
2. A grade tem seletor de data e botão **Hoje**. Dias anteriores incluem hospedagens encerradas; dias futuros incluem hóspedes que continuarão no hotel e reservas confirmadas. A consulta de outras datas é somente leitura. A limpeza mostrada na visão de hoje continua sendo o estado operacional atual, não uma reconstrução histórica.
3. **Conferir caixa** consulta os registros do dia escolhido no backend. Inclui o dia seguinte para atribuir corretamente movimentos de plantões que atravessam a meia-noite. Vendas são consultadas pela criação e pelo recebimento, para incluir uma venda antiga paga no dia escolhido. O fechamento de turno fica disponível apenas no plantão atual, após o carregamento.
4. O funcionário vê saídas, dinheiro esperado no caixa e valor a guardar. Total de entradas, totais por forma de pagamento e a lista detalhada de recebimentos ficam visíveis apenas à gerência nessa tela. Trata-se de restrição de apresentação: as permissões existentes da recepção ainda permitem ler os registros operacionais usados para calcular o saldo.
5. A revisão confirmou que preços do cadastro são usados em novas operações. Compras e vendas anteriores guardam seu próprio preço unitário. Um reajuste no cadastro não altera dinheiro recebido no passado. Para corrigir um lançamento errado, use **Financeiro → Fluxo de caixa**, selecione o mês e edite a entrada ou a saída. A correção financeira fica preservada como ajuste da gerência. Essa correção não reescreve o preço da operação original no estoque nem no histórico operacional de Conferir caixa. O formulário do produto agora explica essa distinção.
6. O financeiro já permitia lançar e editar meses anteriores. A navegação foi explicitada como **Mês para consultar ou lançar**, e a data sugerida de um pagamento agora acompanha o mês escolhido. Informe saldos anteriores ao primeiro lançamento em **Saldos iniciais** e cadastre as entradas e saídas históricas nas respectivas datas, sem duplicar esses valores no saldo inicial.
7. O cadastro do quarto preserva o estado atual de limpeza quando a edição não altera explicitamente esse campo. Um formulário antigo não deve restaurar “sujo” depois de a camareira concluir a limpeza. Alterações explícitas conflitantes são recusadas. A grade de limpeza diferencia quartos limpos em verde, sujos em tom claro e tarefas em andamento com o nome da camareira. Não foi feita uma alteração em massa dos estados existentes: registros antigos precisam ser conferidos antes de corrigi-los.
8. A geladeira escolhe a chegada ativa mais recente entre os dois cadastros de hospedagem, como a grade. O seletor mostra quarto e hóspede e acompanha mudanças de seleção. Novas vendas a cobrar guardam o identificador da hospedagem. O serviço e as regras verificam se ela continua ativa e se o quarto e o nome correspondem. Vendas antigas sem identificador não são vinculadas automaticamente; uma cobrança pendente sem vínculo bloqueia conservadoramente a liberação do quarto até ser conferida.
9. O painel do funcionário consulta saídas previstas para hoje ou atrasadas e mostra as pendências. Os valores incluem hospedagem, adicionais e geladeira, com consultas específicas aos registros envolvidos. Pendências da reserva devem ser recebidas pela gerência; vendas da geladeira podem ser recebidas na tela da geladeira.
10. A função **checkout-noon** está preparada para rodar diariamente às 15:00 UTC, equivalentes às 12:00 de São Paulo. Encerra apenas reservas/hospedagens diárias com saída prevista para o próprio dia e sem pendências. Não processa automaticamente hospedagens de dias anteriores. A grade respeita o período cadastrado; pendências financeiras antigas permanecem nos alertas e não são consideradas prova de ocupação atual. Rotativos ficam fora dessa rotina. Status, liberação dos intervalos reservados, limpeza e auditoria são gravados juntos em uma transação. Repetir a operação não duplica o checkout. Uma edição financeira em andamento ou um cadastro inconsistente impede a liberação naquele processamento; a recepção pode tentar a liberação manual depois. A função não depende de navegador aberto.
11. O café na grade passou a ter fundo amarelo, contorno, quantidade e o texto **Café** ou **Sem café**. Na hospedagem diária da recepção, os cafés incluídos são contados da manhã seguinte à entrada até a manhã da saída.

## Publicação necessária

As instruções de publicação desta entrega foram substituídas pelo fluxo atual
descrito em [Publicação na Cloudflare](publicar-cloudflare.md). Aplique também
as migrações e hooks do PocketBase da versão publicada. Em homologação, confira
os dois perfis, o checkout, o agendamento e as regras antes da produção.

## Verificação local

Testes automatizados de checkout e ocupação, operações, financeiro, estoque, limpeza com simulação local de autorização e exportação contábil. TypeScript verifica frontend e servidor; ESLint e build de produção complementam a verificação. Os testes de serviço utilizam dados fictícios. Não substituem homologação visual autenticada nem o teste do agendamento real no PocketBase.

A transação de checkout usa o nó operacional `erp_geral` para manter as verificações e alterações atômicas entre os módulos. Isso exige leitura do estado no servidor e pode ter custo/contensão em bases grandes. O histórico do caixa, em contraste, permanece limitado ao intervalo consultado. Acompanhe os logs do agendamento em produção.

## Correção após publicação: ocupação antiga na grade

A regra anterior havia removido a verificação da data de saída e tratava qualquer status `hospedado` como ocupação atual, inclusive em registros antigos nunca encerrados. A regra foi corrigida para exigir entrada ≤ dia consultado ≤ saída, tanto para reservas quanto para hospedagens da recepção (incluindo saída calculada pelas diárias). O dia de saída permanece ocupado até o checkout; datas futuras e passadas continuam consultáveis. O checkout automático foi limitado às saídas do dia para não transformar quartos de registros antigos em quartos sujos. Nenhum registro histórico foi excluído ou encerrado nessa correção. Para publicar a versão atual, consulte [Publicação na Cloudflare](publicar-cloudflare.md).
