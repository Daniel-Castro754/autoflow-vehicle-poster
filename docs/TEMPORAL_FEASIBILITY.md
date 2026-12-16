# Avaliação do Temporal para o AutoFlow

## Decisão

Manter o orquestrador atual e o SQLite durante a validação do Marketplace. As falhas encontradas envolvem seleção de trabalho, evidências do formulário, autorização, reservas e confirmação no navegador. Uma substituição do agendador não resolve a falta de comprovação de um anúncio nem a indisponibilidade de um grupo. A extensão continua necessária para a operação existente.

A comparação conceitual partiu dos [fluxos do Postiz](https://github.com/gitroomhq/postiz-app/tree/main/apps/orchestrator/src/workflows). A implementação é própria. Nenhum trecho ou pacote do Postiz foi incorporado.

## Avaliação técnica

| Questão                 | Solução desta entrega                                                        | Alternativa a experimentar                                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reinício e espera       | SQLite com versão, histórico, reserva, evidência da fase e próxima tentativa | [Execução durável](https://docs.temporal.io/workflow-execution) com temporizadores e sinais do executor autenticado                                                    |
| Atividade sem progresso | Prazo de etapa separado do último sinal de vida                              | [Prazos e heartbeats de atividades](https://docs.temporal.io/develop/typescript/activities/timeouts) com checkpoints mínimos                                           |
| Efeito externo incerto  | Intenção persistida, consulta correlacionada e bloqueio de repetição         | [Políticas de repetição](https://docs.temporal.io/encyclopedia/retry-policies) independentes para leitura e para envio. O bloqueio de duplicidade permanece no domínio |
| Operação                | Banco, backup e contêiner existentes                                         | Worker TypeScript, serviço gerenciado ou infraestrutura própria, autenticação, histórico, observabilidade, retenção e recuperação adicionais                           |

## Experimento proposto após o piloto

1. Medir espera por fase, atraso de agenda, reservas órfãs, reconciliações, duplicidades e custo de operação no sistema atual. Priorizar uma comparação se incidentes persistirem em várias execuções ou surgir necessidade de workers distribuídos.
2. Em ambiente descartável, iniciar somente a consulta de resultados fictícios. Usar IDs opacos de organização, trabalho e execução. Guardar credenciais, imagens e dados pessoais fora do histórico do workflow.
3. Reproduzir perda de resposta depois da intenção, queda antes e depois do clique, reinício de worker, versão anterior em execução, pausa e restauração. Comparar o estado final com a fila SQLite. Exigir zero envio adicional, zero confirmação sem identidade, isolamento entre organizações e conservação do agendamento.
4. Só considerar migração com benefício medido, custo aprovado e restauração ensaiada. Usar um único proprietário de execução por trabalho e uma transição reversível. No retorno, interromper novos agendamentos, drenar consultas e reconciliar todas as intenções antes de devolver a posse ao motor anterior.

Nenhum serviço Temporal foi instalado. Esta é uma avaliação de arquitetura. Não há medições comparativas de latência ou custo.
