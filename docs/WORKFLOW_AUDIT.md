# Auditoria de execução e reconciliação

Base avaliada em `0cb1adc` (PR #276). A referência arquitetural foi a separação entre trabalho persistente, execução de efeitos externos e consultas. A implementação é própria e preserva Node, SQLite, a extensão e a fila existentes.

## O que já existe

| Operação  | Estado durável e responsável                                                           | Regra de retomada e lacuna observada                                                                                                                                 |
| --------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agendar   | `publication_jobs`, `autopilot_state`, `autonomous-scheduler.ts`                       | Respeitar agenda, política, capacidade e reserva. Faltava distinguir fila vencida de executor sem presença recente.                                                  |
| Entregar  | `central_execution_commands`, `pollExecutionCommand`, ACK e `/start`                   | A entrega tem prazo, UID e revisão. Antes de iniciar, o comando pode expirar sem consumir uma falha de formulário. Um início com resposta perdida usa o mesmo token. |
| Executar  | `pendingCommandStart`, `pendingJob`, `execution_stage` e heartbeat ligado ao documento | A execução existente mantém o DOM no navegador. O último estágio sozinho não conserva o histórico de atividades nem a política temporal de cada etapa.               |
| Validar   | `selector_recovery_validations`, plano de audiência e `completeDraftValidationInTx`    | Uma aprovação conserva o agendamento. Uma falha de audiência pode liberar o circuito do perfil sem liberar o anúncio. Uma revisão do mesmo veículo continua isolada. |
| Publicar  | `centralPublishGuard`, `publish-check`, `publish-started`, `pendingPublishes`          | Somente após revalidar a autorização, persistir a intenção e conferir o DOM novamente. Nunca inferir sucesso de uma navegação.                                       |
| Confirmar | Evento de navegação, `AUTOFLOW_VERIFY_PUBLICATION_TARGET`, `pendingResults` e ledger   | O worker preserva a intenção e a fila de resultados. Um reinício após a navegação podia perder o único evento de verificação do item.                                |
| Encerrar  | `fill-result`, `completeExecutionCommand`, histórico, incidentes e conflitos           | O retorno inconclusivo continua cercado. Comando encerrado não comprova anúncio ativo.                                                                               |

## Critérios de operação

- Manter separadas a autorização de envio e a consulta de resultados. Em caso de dúvida sobre um efeito externo, reconciliar o identificador e o destino antes de qualquer repetição.
- A fase de conferência pode retomar em modo leitura. Um documento perdido invalida os controles do formulário. Nunca reutilizar uma aprovação de outro documento, perfil ou veículo.
- Medir tempo desde o último progresso separadamente do último sinal de vida. Um heartbeat repetido não reinicia o prazo da fase.
- Expor motivos por trabalho, sem pausar a organização por uma falha individual. Preservar pausas administrativas, restrições, limites, quarentena e conflitos.
- Manter os canais complementares independentes. Uma publicação em página, Instagram ou Telegram não preenche o ledger do Marketplace.
- A infraestrutura estar pronta e a integração simulada passar não comprovam uma publicação real. Um piloto exige veículo sem equivalente ativo, elegibilidade, executor atual, autorização expressa e isolamento da fila.
