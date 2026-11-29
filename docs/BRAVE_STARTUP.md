# Inicialização local do Brave (Windows)

Recurso opcional, somente no login interativo. Não instala extensões, não
altera sessões, pausas, fila, cookies ou credenciais e não abre Facebook
diretamente. Abrir um navegador pode acordar extensões já instaladas; habilite
somente perfis cujo comportamento existente foi revisado pelo operador.

1. Crie `%LOCALAPPDATA%\AutoFlow\brave-startup.json` (fora do Git), com
   `version: 1`, `organizationId` (ID real, instalação de uma organização)
   e `profiles` (1–4 objetos com id, name, directory, enabled).
2. Use nomes exatos do cadastro e do Local State do Brave, e apenas pastas
   Default ou Profile N já existentes. Exemplo fictício:

```json
{"version":1,"organizationId":12,"profiles":[{"id":8,"name":"Comercial","directory":"Default","enabled":false}]}
```

3. Habilite somente os perfis aprovados. Execute
   `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-brave-session.ps1 -PlanOnly`
   na instalação principal. O plano é somente leitura e não cria janelas.
4. Se o plano estiver correto, execute
   `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-brave-startup-task.ps1 -Enable`.
   Não substitui tarefas existentes nem dispara o navegador imediatamente.
5. Após um login, consulte
   `%LOCALAPPDATA%\AutoFlow\brave-startup-status.json` e a supervisão do AutoFlow.
   launch_requested indica solicitação ao Windows, não confirmação de abertura,
   extensão, autenticação ou publicação.

A primeira sondagem exige Docker saudável e API local pronta (porta 3333).
A consulta de contas usa SQLite somente leitura dentro do container existente,
sem tokens. Mapeamentos divergentes, pausas do servidor, trabalhos filling ou
awaiting_confirmation, conta desconectada, manutenção e configuração inválida
impedem abertura. Se algum processo Brave já estiver ativo antes da primeira
abertura, a rodada toda é ignorada, inclusive processos em segundo plano.
Não identifica janelas por perfil, não desativa restauração nativa do navegador
e não garante ausência de corridas com abertura manual ou mudança de fila.

A recuperação periódica é opcional: após homologação do gerenciamento central, confira `start-brave-session.ps1 -PlanOnly -Recovery` e instale `install-brave-recovery-task.ps1 -Enable` somente se aprovado. A tarefa consulta a política, tenta apenas quando Brave está completamente fechado, respeita cooldown de 20 minutos e não fecha processos. A pausa local da extensão é
preservada mas não pode ser inferida por SQLite; mantenha esses perfis
desabilitados no arquivo de configuração até homologação explícita.
O marcador `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag` impede abertura;
também respeita docker-maintenance.flag. Desabilitar a tarefa no Agendador
impede novas execuções automáticas, sem fechar janelas existentes.
Não executa antes do login, nem quando Windows está suspenso/desligado.

Teste offline: `powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\brave-startup.ps1`.
A validação real no Windows exige primeiro o plano e depois um login controlado.
