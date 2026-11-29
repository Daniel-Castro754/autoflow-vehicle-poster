# Auto Flow sempre ativo no Docker Desktop (Windows 11)

Este projeto já inclui um `Dockerfile`. O `compose.yaml` inicia **um** serviço,
que entrega painel compilado, API e agendamentos em `http://localhost:3333`.
Não precisa de Postgres nem de outro container para os dados: a aplicação
continua usando SQLite.

## Antes de começar

- Docker Desktop instalado, em execução e com WSL2 funcional.
- Diretório local: `$HOME\autoflow-vehicle-poster` (ajuste se for outro).
- Pare qualquer execução anterior com `npm run dev`, `npm run dev:api`
  ou pelo inicializador AutoFlow.exe. **Não execute duas instâncias no mesmo banco**.
- Não troque o valor de `AUTH_SECRET` de uma instalação já usada: ele protege
  sessões e pode estar ligado à recuperação de credenciais.
- Não envie o conteúdo do `.env` para GitHub, issues, chats ou logs compartilhados.

## 1. Preparar a configuração

No PowerShell:

```powershell
cd "$HOME\autoflow-vehicle-poster"
git switch main
git pull --ff-only
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
notepad .env
```

Configure no `.env`:

- `AUTH_SECRET`: mínimo 32 caracteres aleatórios; **reutilize o atual** se já
  houver contas, cofre ou dados.
- `INITIAL_ADMIN_EMAIL` e `INITIAL_ADMIN_PASSWORD` (mínimo 12 caracteres)
  somente para criar o administrador de um banco vazio.
- `GOOGLE_CLIENT_ID` se quiser o login Google.
- `PUBLIC_ORIGIN=http://localhost:3333` para usar o painel no endereço padrão.
- `SCHEDULE_TIMEZONE=America/Sao_Paulo`.

Para gerar um novo segredo **somente em uma instalação nova**:

```powershell
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

O Compose força `HOST=0.0.0.0` **dentro do container** e publica a porta apenas
em `127.0.0.1` **no Windows**. Assim a interface não é exposta à rede local.
Não altere `HOST` ou `DATA_DIR` para contornar problemas de acesso.

## 2. Proteger dados que já existem

O arquivo `compose.yaml` usa a montagem `./data:/app/data`; portanto,
reaproveita `data/autoflow.db`, `data/uploads` e os demais arquivos do cofre
no mesmo diretório do projeto. Não existe migração automática para um volume
vazio e não se deve apagar `data`.

Se o banco `data/autoflow.db` já existir, **com o Auto Flow parado**,
faça um backup consistente antes do primeiro deploy:

```powershell
if (Test-Path .\data\autoflow.db) {
    New-Item -ItemType Directory -Force .\backups | Out-Null
    npm run backup -- create .\backups
}
```

Guarde também uma cópia do backup em outro disco. Nunca copie um SQLite ativo
como se fosse um backup consistente. O backup do projeto inclui o banco,
as imagens e os arquivos necessários do cofre.

## 3. Subir uma vez; continuar automaticamente

```powershell
docker compose up -d --build
docker compose ps
Invoke-RestMethod http://localhost:3333/api/health/ready
```

O resultado esperado da última chamada é `status: ready`. Depois abra
**http://localhost:3333**. No Docker Desktop, a stack aparecerá como
`autoflow-vehicle-poster`.

`restart: unless-stopped` reinicia o container após falha ou reinício do
serviço Docker, exceto quando ele foi interrompido manualmente. Para o
Docker Desktop iniciar com o Windows, habilite **Settings → General →
Start Docker Desktop when you sign in**.

**Limite:** isso não mantém nada rodando com o PC desligado, em suspensão,
ou antes de o Docker Desktop iniciar após o login do Windows.

## Operação diária

```powershell
docker compose ps
docker compose logs --tail=100 app
docker compose restart app
docker compose stop app
docker compose start app
```

Quando você atualizar o código:

```powershell
git pull --ff-only
docker compose up -d --build
```

Se houver alterações locais em arquivos versionados, resolva-as antes do
`git pull`; **não use `git reset --hard` para forçar atualizações**.

Para backup futuro, primeiro pare o serviço, crie e verifique a cópia
e depois volte a iniciar:

```powershell
docker compose stop app
npm run backup -- create .\backups
docker compose start app
```

Para validar um backup específico:

```powershell
npm run backup -- verify ".\backups\autoflow-backup-AAAA-MM-DD..."
```

Substitua o nome de exemplo pela pasta realmente criada.

## Backup automático e troca segura da chave (Docker Desktop)

O script `scripts/backup-docker.ps1` executa o backup **sem instalar npm no host**.
Ele usa a imagem Docker já criada em um serviço temporário dedicado ao backup,
sem parar ou reiniciar o serviço `app`. Exige o container saudável e verifica
a cópia específica antes de registrar sucesso:

```powershell
cd "$HOME\autoflow-vehicle-poster"
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup-docker.ps1
docker compose ps
```

O destino padrão é `backups/`. O script nunca exclui backups antigos;
acompanhe o espaço ocupado e **guarde outra cópia fora do computador**.
A verificação de hash/SQLite não substitui um ensaio de restauração.

Para configurar backup diário **às 03:00**, somente quando a sessão Windows
estiver aberta e o Docker Desktop funcionando:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-backup-task.ps1 -At 03:00
Get-ScheduledTask -TaskName "AutoFlow - Backup Diario"
```

O agendamento é opcional e só é criado após executar o instalador.
O script não agenda publicações no Marketplace e não interrompe o AutoFlow.
Prefira horários de baixa atividade para reduzir I/O e conflitos de arquivos.
O Docker Desktop não executa uma tarefa com o computador desligado.

### AUTH_SECRET exposto: rotação offline para banco sem credenciais criptografadas

**Não copie o segredo em chats ou comandos.** O `AUTH_SECRET` atual foi usado
para criar o cofre Linux, portanto uma troca cega pode inutilizar credenciais.
O script de rotação verifica a tabela de segredos e **recusa executar** se
encontrar chaves criptografadas. Não apaga `vault-key.json`.

```powershell
cd "$HOME\autoflow-vehicle-poster"
node scripts/rotate-auth-secret.mjs --check
# Se a checagem permitir, crie um backup antes de continuar:
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup-docker.ps1
docker compose stop app
node scripts/rotate-auth-secret.mjs --apply
docker compose up -d --force-recreate app
docker compose ps
Invoke-RestMethod http://localhost:3333/api/health/ready
```

O comando `--apply` exige backup **válido das últimas 24 horas** na pasta
`backups/`, gera uma nova chave criptograficamente segura e altera apenas
`AUTH_SECRET` no arquivo `.env`. **A nova chave não é exibida no terminal**.
As sessões antigas deixam de funcionar: entre novamente no painel e renove
a autenticação da extensão, se usada.

**Se a checagem recusar por haver credenciais criptografadas, não tente
contornar apagando o cofre.** A instalação exige uma migração criptográfica
específica antes da rotação; preserve a chave e o backup atuais até realizar
esse procedimento.

Depois do primeiro login bem-sucedido, você pode deixar
`INITIAL_ADMIN_PASSWORD=` vazio no `.env`: esse campo só é necessário se
o banco **não tiver usuários**. Mantenha uma cópia protegida da chave atual
em um gerenciador de senhas, fora do GitHub.

## Atenção: Google, Brave e Activepieces

- **Google:** autorize `http://localhost:3333` como origem JavaScript na
  configuração OAuth. A primeira vinculação ainda exige a senha do Auto Flow.
- **Extensão Brave:** continua acessando a API em `127.0.0.1:3333` no Windows.
  O Docker mantém a API viva, **não inicia nem mantém o Brave aberto** e não
  torna o Facebook Marketplace independente da extensão/navegador.
- **Activepieces:** a ponte atual em `scripts/activepieces-bridge.mjs` é um
  comando separado. Subir o container não a torna automaticamente recorrente;
  consulte `docs/ACTIVEPIECES_BRIDGE.md`.

### Solução de problemas

- `AUTH_SECRET deve ter pelo menos 32 caracteres`: complete `.env` com o
  segredo correto; para dados existentes não gere outro.
- `port is already allocated`: encerre a execução antiga da API/launcher
  que ocupa a porta 3333. A extensão também pressupõe essa porta.
- `permission denied` em `/app/data`: confira permissões/compartilhamento
  de arquivos do Docker Desktop; não execute duas instâncias no mesmo SQLite.
- Login Google falha: confira o `GOOGLE_CLIENT_ID`, a origem
  `http://localhost:3333` e os logs do container.
- `unhealthy`: verifique `docker compose logs --tail=100 app`; a
  verificação de integridade consulta `/api/health/ready`. O Docker não
  reinicia um processo apenas porque o healthcheck ficou unhealthy.


## Etapa 5.1 — Inicializacao opcional no login do Windows

O Compose ja utiliza restart: unless-stopped. A tarefa opcional de login
inicia o Docker Desktop se o contexto desktop-linux estiver indisponivel
e o processo Desktop ainda nao estiver aberto. Depois verifica a identidade
do container Compose existente e aguarda o healthcheck ficar saudavel.
Nao executa git pull, npm, build, compose up, start, restart, stop ou remove.
Um container parado/pausado deliberadamente continua parado. Se ainda nao
existe container ou a verificacao falha, o operador deve diagnosticar.
Nao usa o launcher de desenvolvimento nem cria uma segunda API.

Teste offline (na worktree de testes, sem acessar Docker):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\docker-startup.ps1
```

Somente depois de incorporar o PR e atualizar a instalacao principal,
em uma sessao Windows com Docker Desktop instalado:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-docker-session.ps1 -CheckOnly
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-docker-startup-task.ps1 -PlanOnly
```

O primeiro comando diagnostica o container, sem iniciar o Docker Desktop;
o segundo apenas mostra a tarefa que seria instalada. Para autorizar o
agendamento, execute separadamente:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-docker-startup-task.ps1
Get-ScheduledTask -TaskName "AutoFlow - Inicializacao Docker"
```

A tarefa e exclusiva para o usuario interativo atual, sem elevacao, sem
senha armazenada e nao substitui tarefas existentes. Comeca no proximo
login; nao e executada imediatamente pelo instalador. O limite da tarefa
e 10 minutos. A verificacao aguarda por padrao 240 segundos (cada chamada
Docker tem limite de espera de 10 segundos, alem do encerramento do CLI).
O mutex local evita duas verificacoes simultaneas na mesma sessao.
Apenas estados fixos sao registrados em
%LOCALAPPDATA%\AutoFlow\docker-session.log, com rotacao em 256 KiB.
Nao grava respostas brutas do Docker, variaveis .env ou credenciais.
Codigo de saida 0: saudavel ou outra verificacao em andamento; 1:
indisponivel no prazo; 2: parado ou identidade/healthcheck inesperado.
O comando -CheckOnly tambem grava diagnostico local.

Para desabilitar, use o Agendador de Tarefas ou:

```powershell
Disable-ScheduledTask -TaskName "AutoFlow - Inicializacao Docker"
```

A tarefa nao substitui o ajuste de energia do Windows, nao acorda o PC,
nao executa antes do login, nao abre perfis Brave e nao monitora a API
continuamente depois da verificacao inicial. O Docker Desktop precisa
estar funcional no contexto desktop-linux. Caminhos nao padrao do
executavel exigem ajuste ou o inicio nativo do Docker Desktop. O teste
offline valida sintaxe e classificacao de estados, nao comprova a
execucao real da tarefa, reinicio do Windows ou disponibilidade 24/7.


## Etapa 5.2 — Monitor externo de infraestrutura

O monitor consulta o contexto local desktop-linux, a identidade e o healthcheck
do container Compose e, quando este esta saudavel, a resposta JSON ready da
API em 127.0.0.1:3333. Nao segue redirecionamentos, nao usa proxy HTTP e nao
transmite credenciais. O parametro -Port permite ajustar a porta local.
Nao executa nenhuma recuperacao, alteracao no Docker ou acesso ao banco.

Estados: ready, waiting (inicializacao), stopped (parado/pausado),
engine_unavailable, container_unavailable, unhealthy, api_unavailable
e unexpected_container. Os dois primeiros estados de espera/parada
nao sao incidentes; o monitor nao distingue a causa exata de cada falha.
O registro contem horario UTC, estado, inicio do estado observado,
contagem de observacoes consecutivas e indicador de incidente.
Observacoes consecutivas nao comprovam continuidade durante intervalos
em que o PC ou a tarefa esteve desligado.

Estado mais recente: %LOCALAPPDATA%\AutoFlow\docker-monitor-state.json.
Historico de transicoes: docker-monitor.log e docker-monitor.log.1
no mesmo diretorio, rotacao a partir de 256 KiB. Nao grava respostas
brutas do Docker/API. Estado ilegivel ou invalido inicia nova contagem.

Teste offline, sem executar consultas reais:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\docker-startup.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\docker-monitor.ps1
```

Apos homologacao, na instalacao principal:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\monitor-docker-infrastructure.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\monitor-docker-infrastructure.ps1 -Status
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-docker-monitor-task.ps1 -PlanOnly
```

Para autorizar a tarefa recorrente, separadamente:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-docker-monitor-task.ps1 -IntervalMinutes 2
Get-ScheduledTask -TaskName "AutoFlow - Monitor Infraestrutura"
```

Intervalo de 2 a 60 minutos. Tarefa interativa limitada a um minuto por
execucao, sem elevacao, sem sobreposicao pelo Agendador e mutex de sessao,
sem substituir tarefa existente. Desabilitar com Disable-ScheduledTask
-TaskName "AutoFlow - Monitor Infraestrutura". Nao instalar em worktrees.
A consulta -Status mostra a ultima observacao, nao uma checagem nova.
O monitor depende de sessao Windows ativa, Docker CLI e disco local.
Nao monitora a partir de outra maquina, nao acorda o PC e nao envia
alertas pelo Telegram nesta etapa. A tarefa e os probes reais ainda
precisam de homologacao Windows; testes offline nao comprovam disponibilidade.


## Etapa 5.3 — Recuperacao limitada da infraestrutura

O monitor continua somente observacao por padrao. O parametro opcional
-RecoverEngine autoriza solicitar a inicializacao do Docker Desktop
quando o engine local esta indisponivel, o Desktop nao esta em execucao
e o executavel padrao existe. Sao exigidas pelo menos tres observacoes
consecutivas, abrangendo ao menos quatro minutos, com observacao atual
de ate 30 segundos. Lacunas maiores que duas vezes o intervalo mais
um minuto reiniciam a contagem. A cada tentativa, engine, processo e
marcador de manutencao sao conferidos novamente.

O journal local docker-recovery-attempts.json registra a reserva antes
do Start-Process. Intervalo minimo de uma hora e no maximo tres reservas
nas ultimas 24 horas. Um journal corrompido ou com horario futuro impede
a recuperacao. Uma tentativa consumida nao significa Desktop saudavel;
o monitor precisa comprovar recuperacao nas observacoes seguintes.
Nao apagar o journal para contornar o limite.

A recuperacao nao reinicia, cria, para ou remove containers. API
indisponivel, container unhealthy, ausente ou inesperado exigem revisao
manual, pois nao e possivel provar ausencia de uma publicacao em curso
somente a partir do healthcheck. Containers parados permanecem parados.
A politica restart unless-stopped do Docker continua responsavel pela
retomada do container. O monitor e o inicializador de login agora usam
o mesmo mutex de sessao.

Para suspender a inicializacao automatica do Desktop pelos scripts
AutoFlow durante manutencao, crie o marcador:

```powershell
New-Item -ItemType Directory -Force "$env:LOCALAPPDATA\AutoFlow" | Out-Null
New-Item -ItemType File -Force "$env:LOCALAPPDATA\AutoFlow\docker-maintenance.flag" | Out-Null
```

Para voltar a permitir a politica previamente autorizada:

```powershell
Remove-Item -LiteralPath "$env:LOCALAPPDATA\AutoFlow\docker-maintenance.flag"
```

O marcador nao para o Desktop ou o container, nem interfere na opcao
nativa de inicio automatico do Docker Desktop. Antes de fechar o Desktop
deliberadamente, use o marcador ou desabilite a tarefa de recuperacao.
A inicializacao de login e separada do orcamento das tentativas periodicas.
A tarefa de monitoramento pode ser planejada com -PlanOnly -RecoverEngine;
somente instalar com -RecoverEngine apos autorizacao e homologacao.
O instalador nao sobrescreve uma tarefa anterior; revise-a antes de
mudar o modo. O limite de execucao passa a dois minutos.

Teste offline: powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\docker-recovery.ps1
Nenhum teste offline inicia Docker ou altera anuncios. A recuperacao
real, a tarefa Windows e o comportamento apos reinicio ainda precisam
ser homologados; este mecanismo nao garante operacao 24/7.

### Compatibilidade de persistencia com Windows PowerShell 5.1

Os arquivos docker-monitor-state.json e docker-recovery-attempts.json
usam substituicao atomica com caminho de backup explicito no mesmo
volume. Cada substituicao conserva somente a versao anterior em
um arquivo com sufixo .previous. Essa copia e diagnostica; nunca e
restaurada automaticamente nem usada para reiniciar o orcamento de
recuperacao. Falha na reserva continua impedindo o inicio do Desktop.
Os testes offline exercitam criacao e duas substituicoes consecutivas
com a mesma rotina usada em producao.


## Etapa 5.4 — Supervisao e reconexao dos perfis Brave

A extensao ja possui alarmes periodicos, recuperacao ao iniciar o Brave,
renovacao de sessao autorizada, entrega de resultados duraveis e verificacao
do documento anterior antes de consumir novos trabalhos. Se uma verificacao
preliminar de recuperacao falhar, a extensao agora tenta enviar presenca
e consumer_check_failed para o mesmo perfil, sem despachar trabalho, alterar
pausa ou renovar lease. O proximo alarme repete o fluxo normal. Se a sessao
ou API nao permitir comunicacao, a presenca permanece desconhecida.

GET /api/operations/profile-supervision exige administrador autenticado
e retorna ate 250 perfis da organizacao, com indicador de truncamento,
contagens de trabalhos ativos/em revisao, evidencia recente e orientacao
fixa. A consulta listar_perfis do Commander inclui a mesma classificacao,
sem ampliar as permissoes de escrita ou criar uma ferramenta de execucao.

As prioridades sao preservar trabalhos ativos/em revisao, respeitar a
pausa do servidor, verificar presenca, orientar revisao de sessao AutoFlow
ou Facebook quando houver diagnostico recente, respeitar pausa local e
aguardar nova comunicacao ou as regras operacionais. A presenca nao prova
que um perfil Brave especifico esta aberto. A retransmissao de diagnostico
antigo nao conta como evidencia nova: para esta supervisao o horario
observado e o recebimento precisam estar nos ultimos cinco minutos.
Isso nao modifica a politica de elegibilidade da fila.

Nao inicia nem fecha Brave automaticamente, nao armazena credenciais
Facebook, nao contorna login, desafios ou pausa e nao reenvia publicacoes
incertas. Nao ha observacao de processos Windows por perfil. O endpoint
e a consulta do Commander sao somente leitura, nao uma nova tela do painel.
Testes offline incluem isolamento, sinais vencidos, pausa, trabalhos em
revisao e falha simulada de recuperacao. A homologacao com os perfis reais
exige atualizar a instalacao principal, recarregar a extensao em cada
perfil sem trabalho ativo e verificar a comunicacao; nao foi realizada.


## Etapa 5.5 — Relatorio operacional pelo Telegram

O comando existente /supervisao e o resumo diario opcional das 21:30
(America/Sao_Paulo) usam a mesma classificacao de perfis da etapa 5.4.
Incluem contagens por estado, trabalho em execucao/revisao e, no comando,
orientacao fixa para ate cinco perfis que exigem verificacao. A consulta
nao confirma login Facebook e nao altera fila, pausa ou configuracao.
Continuam valendo autorizacoes existentes de usuario/destino, categorias
opt-in e deduplicacao da entrega diaria. Nao cria bot ou categoria nova.

Opcionalmente, o monitor Windows pode compartilhar sua ultima observacao
por meio do arquivo data/docker-monitor-report.json, gravado atomicamente
com -ShareReport. So compartilha versao, estado, horario UTC, intervalo
e decisao de recuperacao; nenhum log, token ou caminho local. O servidor
le o arquivo local limitado a 4096 bytes e exibe apenas valores conhecidos.
Observacao futura, invalida ou ausente nao confirma saude; uma observacao
mais antiga que duas vezes o intervalo mais um minuto e indicada como
vencida. A observacao nao e prova de disponibilidade continua.

Para habilitar na instalacao principal, apos a homologacao:
1. Confirme o ID da organizacao autorizada e configure
   AUTOFLOW_INFRA_REPORT_ORG_ID no .env com esse ID (nao assumir 1).
   Recrie o container para carregar a configuracao em janela segura.
2. Use -ShareReport no monitor ou no instalador da tarefa recorrente.
   A tarefa existente nao e sobrescrita; revise antes de mudar o modo.
3. Consulte /supervisao no grupo autorizado. O resumo diario inclui
   a mesma observacao quando a categoria daily estiver habilitada.

Planejar sem instalar:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-docker-monitor-task.ps1 -PlanOnly -ShareReport
```

Para desabilitar o compartilhamento, retire a opcao da tarefa e limpe
AUTOFLOW_INFRA_REPORT_ORG_ID no ambiente do servidor. Desativar a opcao
de escrita sozinho nao apaga a observacao anterior, que pode aparecer
ate vencer. Os dados de infraestrutura sao do host inteiro, portanto
somente uma organizacao explicitamente autorizada pode consulta-los.
A resposta continua visivel ao grupo Telegram configurado.

O bot depende da API/servidor em funcionamento: nao envia alerta durante
uma queda total do Docker ou com PC desligado. Nao ha envio externo a
partir do monitor Windows nesta etapa. Sem nova observacao, o relatorio
nao deduz a causa da falha. Testes offline nao enviam Telegram real.

Testes: npm run test:infrastructure-report, npm run test:telegram-commander,
npm run test:telegram-monitor e os testes PowerShell da etapa 5.


## Etapa 5.6 — Backup online verificado

O backup diario usa o snapshot SQLite e copia uploads/cofre para um
diretorio temporario. Confere os hashes dos uploads antes/depois da
copia, repete a listagem da origem, confere o cofre copiado e valida
o manifesto e a integridade SQLite antes de renomear o diretorio.
O comando create-json verifica novamente a copia concluida e informa
seu ID exato, eliminando a selecao ambigua da pasta mais recente.

A rotina Docker exige o container existente e saudavel no contexto
desktop-linux, respeita o marcador de manutencao, usa uma execucao
temporaria sem build/pull/dependencias e nao executa stop/restart/up.
A tarefa nao deve ser instalada em worktrees. O mutex evita backups
simultaneos na mesma sessao; nao coordena outros hosts nem comandos
manuais que ignorem o mutex. A execucao usa a imagem local ja atualizada.
O agendamento continua opcional, uma vez por dia as 03:00 por padrao.

Planejar e consultar (na instalacao principal, apos homologacao):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-backup-task.ps1 -PlanOnly
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup-docker.ps1 -Status
```

O ultimo estado e a ultima copia verificada ficam em
%LOCALAPPDATA%\AutoFlow\docker-backup-status.json e
docker-backup-last-verified.json, com substituicao atomica.
Uma falha nao apaga o ultimo recibo de sucesso. Se o processo for
interrompido abruptamente, running pode permanecer no estado; confira
a tarefa e a existencia/integridade da copia antes de concluir sucesso.
O recibo registra uma verificacao passada, nao a integridade atual.

Nao ha restauracao automatica, nem exclusao automatica de copias.
O ensaio de restauracao isolado existente continua sendo necessario
para verificar a inicializacao restrita, sem trabalhadores ou
publicacoes. Nao e uma restauracao do servidor ativo. O manifesto
protege contra corrupcao detectavel, nao contra adulteracao intencional
de todos os arquivos e do proprio manifesto.

O snapshot SQLite e as fotos/cofre nao formam uma transacao global.
Uma alteracao concorrente detectada pode interromper o backup; tente
novamente em horario de baixa atividade. Rotacao de chaves deve ser
feita separadamente, fora da janela de backup. Nao garantimos uma
copia perfeitamente atomica entre arquivos se houver mudancas
concorrentes nao detectadas. O backup nao inclui .env, segredos de
ambiente, perfis Brave ou credenciais Google externas: guarde esses
itens de recuperacao separadamente e de forma protegida. Mantenha
uma copia em outro dispositivo e revise o espaco em disco.

Testes offline: npm run test:backup, npm run test:backup-verification
e powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\docker-backup.ps1.
A tarefa real, a copia do estoque real e a recuperacao em outro host
ainda precisam de homologacao. Nao executar os comandos de restauracao
sobre a instalacao principal.
