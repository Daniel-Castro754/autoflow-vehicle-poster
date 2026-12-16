# Divulgação de veículos por canal

## Decisão de implantação

Trate os canais complementares como uma entrega posterior ao piloto do Marketplace. Esta alteração não liga destinos existentes, não cria agendamentos no carregamento e não cadastra anúncios em grupos. O perfil pessoal continua com o orquestrador e a extensão. Cada envio adicional exige um destino independente e a aprovação do administrador.

A primeira implantação deve acontecer em uma cópia isolada com credenciais e destinos de teste. A migração 46 cria três tabelas no SQLite existente. Faça backup verificado do banco, fotos e cofre da versão anterior antes de atualizar. A aplicação rejeita schemas mais novos. Para voltar, interrompa os envios, preserve o estado atual e confira efeitos externos e notificações em trânsito antes de restaurar o backup compatível com o binário anterior. Uma restauração pode perder alterações e reintroduzir itens pendentes. Mantenha a central pausada até reconciliar os registros.

## Como operar

1. Em **Publicações → Fila e histórico → Calendário e canais**, consulte a agenda e as contagens por mês. A data de criação representa trabalhos sem horário definido. O fuso da agenda vem do servidor. O campo de agendamento usa o fuso do navegador e envia um instante absoluto.
2. Com os canais configurados, use **Consultar destinos autorizados**. Selecione um veículo pronto e disponível, a conta e o horário. Confira o texto e as fotos. A prévia usa os dados do estoque e a seleção de fotos do veículo.
3. Autorize o destino mostrado e agende. A fila registra o administrador, o destino, o instante e a impressão digital do conteúdo. Mudança no veículo ou nas imagens exige nova prévia. Fotos locais do Facebook e do Telegram têm o hash verificado novamente durante a leitura.
4. É possível cancelar antes do envio definitivo. Em caso de dúvida depois do envio, consulte o resultado do post identificado na Meta. Sem um identificador verificável, confira o destino diretamente. Um item em revisão impede outro envio do mesmo veículo ao mesmo destino. O botão de consulta nunca publica.
5. **Atualizar agenda** mostra o estado persistido. As métricas são contagens operacionais de trabalhos, confirmações, pendências, revisões, falhas e cancelamentos. Alcance, vendas e impressões ficam fora deste relatório. Para o Marketplace, a contagem confirmada exige uma entrada ativa no histórico externo, clique, identificação e estado ativo no relatório.

## Configuração do servidor

As variáveis são opcionais e ficam vazias por padrão. Use o ambiente protegido do servidor. Não coloque chaves no repositório, em URLs públicas, em comandos de diagnóstico ou na interface. A configuração vale para uma organização por instalação. As demais organizações ainda têm a agenda do Marketplace.

| Variável                                                                       | Utilização                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTOFLOW_CHANNEL_ORG_ID`                                                      | ID numérico da organização autorizada. Sem ele não há consumo dos canais nem entrega de eventos.                                                                                                                             |
| `AUTOFLOW_META_APP_ID`, `AUTOFLOW_META_APP_SECRET`, `AUTOFLOW_META_USER_TOKEN` | Aplicativo e token de usuário previamente autorizado pelo Facebook Login. A troca para longa duração ocorre no servidor.                                                                                                     |
| `AUTOFLOW_META_PAGE_IDS`                                                       | IDs de páginas autorizadas separados por vírgula. A lista é cruzada com as contas e tarefas devolvidas por `/me/accounts`.                                                                                                   |
| `AUTOFLOW_INSTAGRAM_MEDIA_ORIGIN`                                              | Origem HTTPS pública, sob controle do operador, que já serve os mesmos JPEGs em `/uploads/<arquivo>`. Deixe em branco para desativar o Instagram. Nunca abra o painel, o banco ou todo o diretório de dados para a internet. |
| `AUTOFLOW_CHANNEL_BOT_TOKEN`, `AUTOFLOW_CHANNEL_CHAT_ID`                       | Bot próprio de divulgação e ID numérico do chat autorizado. O bot precisa ter permissão para publicar nesse destino. São independentes do bot operacional e dos alertas.                                                     |
| `AUTOFLOW_PUBLICATION_WEBHOOK`, `AUTOFLOW_PUBLICATION_WEBHOOK_KEY`             | URL HTTPS de operador confiável e segredo aleatório com ao menos 32 caracteres. Restrinja a saída de rede ao receptor autorizado.                                                                                            |

### Autenticação e resultados

- **Facebook Pages.** A implementação utiliza Graph v27.0. Habilite as permissões aprovadas para o aplicativo, incluindo listagem de páginas, leitura de engajamento e publicação. Verifique as tarefas exigidas pela [documentação de posts em páginas](https://developers.facebook.com/documentation/pages-api/posts). Cada foto recebe um identificador de mídia não publicada. Um único pedido ao feed associa até dez fotos. A confirmação exige o ID retornado, página autora, estado publicado e link do Facebook.
- **Tokens da Meta.** A [troca para longa duração](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived) grava o token cifrado no cofre da organização. A seleção de páginas e os passos seguintes consultam as concessões atuais. Na janela final de 24 horas, o próximo uso solicita nova troca com a credencial de origem. Um token de origem expirado ou revogado requer nova autorização. Atualize o segredo de ambiente e reinicie o serviço. O servidor não conduz o login interativo.
- **Instagram profissional.** Habilite acesso à conta vinculada à página, incluindo as permissões de leitura básica e de publicação. Consulte a [publicação de conteúdo](https://developers.facebook.com/documentation/instagram-platform/content-publishing). Para uma a dez fotos JPEG, o processo aguarda os contêineres, cria o carrossel quando necessário e publica uma vez. A consulta exige ID, conta proprietária e link. A origem das fotos precisa ser acessível à Meta e servir exatamente os arquivos da prévia.
- **Telegram.** A [Bot API](https://core.telegram.org/bots/api#sendphoto) recebe a foto de capa e a legenda. A confirmação exige resposta positiva, o chat autorizado e o identificador da mensagem. Sem recibo, o envio fica em revisão.

## Retomada e falhas

Cada provedor trabalha em ciclos de 15 segundos com exclusão por reserva e prazos de rede. A central, a publicação automática, a permissão administrativa, o estoque e o limite diário precisam continuar válidos. O limite diário configurado é aplicado por destino complementar. A agenda aceita até 366 dias e descarta envios com mais de uma hora de atraso. Uma interrupção durante a preparação reaproveita os identificadores das mídias já gravados. Pode restar mídia remota não publicada se o serviço cair antes de receber seu identificador.

A transição para `sending` é gravada antes do efeito externo. Um retorno ambíguo ou uma reserva vencida nessa fase leva a `review`. O caminho `confirming` só consulta a Meta e permanece disponível durante a pausa de novos envios. Ele faz até seis tentativas com intervalos crescentes. Uma falha de um canal não pausa os demais. Uma versão de fluxo desconhecida fica fora do consumo. O banco do Marketplace não recebe registros de sucesso desses provedores.

## Notificações assinadas

A conexão do servidor cria gatilhos temporários somente com configuração válida. A inclusão da notificação ocorre na mesma transação do evento. São aceitos eventos novos de intenção, resultado e monitoramento do Marketplace, além de confirmação, consulta pendente, revisão, falha ou cancelamento dos outros canais. A ativação não exporta o histórico. A entrega fica vinculada ao endereço original, sem seguir redirecionamentos.

O JSON contém `eventId`, `provider`, `publicationId`, `event` e `createdAt` em milissegundos. Valide o HMAC-SHA256 em hexadecimal de `X-AutoFlow-Timestamp + "." + corpo_bruto` com a chave compartilhada. Compare em tempo constante com o valor após `sha256=` no cabeçalho `X-AutoFlow-Signature`. Rejeite tempos fora da janela aceita no receptor e deduplique por `Idempotency-Key` igual ao ID do evento. Só responda com sucesso depois de persistir o evento. São até seis tentativas com espera crescente. A entrega pode se repetir se o receptor processar a mensagem e perder a resposta.

## Verificação sem tráfego externo real

Execute `npm run test:publication-channels` para exercitar o banco temporário, a troca de token simulada, a pausa, a recuperação após reinício, a confirmação e os webhooks assinados. Os testes de navegador incluem a agenda no computador e no celular e a separação entre administrador e vendedor. Para o fluxo pela extensão, use `npm run build:extension` e `npm run test:marketplace-publication`. A validação de credenciais e respostas em contas reais requer autorização específica e continua separada.
