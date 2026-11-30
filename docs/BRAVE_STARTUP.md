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
{
  "version": 1,
  "organizationId": 12,
  "profiles": [{ "id": 8, "name": "Comercial", "directory": "Default", "enabled": false }]
}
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
sem tokens. Mapeamentos divergentes, pausas do servidor, trabalhos `filling` ou
`awaiting_confirmation`, comandos centrais ativos em `central_execution_commands`,
conta desconectada, manutenção e configuração inválida impedem abertura. No modo
padrão, se algum processo Brave já estiver ativo antes da primeira abertura, a
rodada toda é ignorada, inclusive processos em segundo plano.

A recuperação periódica é opcional. Em modo central, continua sujeita à política central. No modo legado, somente um opt-in explícito `"legacyRecovery": true` no nível raiz de `brave-startup.json` permite a recuperação: exige piloto automático habilitado, proprietário ativo e último estado do consumidor registrado como habilitado. Um estado ausente ou pausado impede a abertura. A última observação não comprova o estado local atual. Não altera a configuração de autonomia nem reativa a extensão.

### Recuperação individual segura de perfil offline (opcional)

Quando um único perfil configurado ficar offline enquanto outros perfis do Brave permanecem abertos, é possível acionar a recuperação direcionada **sem encerrar ou reiniciar o processo do Brave**:

```powershell
# 1. Conferir o plano somente leitura (não abre janelas):
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-brave-session.ps1 -PlanOnly -Recovery -TargetProfileId <ID> -AllowIndividualProfileLaunch

# 2. Executar somente se o plano retornar state="eligible" para o perfil alvo:
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-brave-session.ps1 -Recovery -TargetProfileId <ID> -AllowIndividualProfileLaunch
```

Regras de segurança obrigatórias da recuperação individual:

- Valida mapeamento único em `brave-startup.json`, `Local State` e SQLite.
- Recusa abrir janela se o perfil tiver comunicado nos últimos 5 minutos (`profile_still_online`).
- Recusa abrir janela se houver trabalho ativo (`filling`), em revisão (`awaiting_confirmation`), comando central ativo (`central_execution_commands`), pausa no servidor ou flag de manutenção.
- Respeita o cooldown persistente de 20 minutos e mutex local.
- **Nunca** utiliza `Stop-Process`, nunca reinicia o navegador e não trata abertura de janela como autorização automática de login ou publicação.

Confira `start-brave-session.ps1 -PlanOnly -Recovery` e instale `install-brave-recovery-task.ps1 -Enable` somente após homologação explícita. A tarefa periódica padrão tenta apenas quando o Brave está completamente fechado, respeita cooldown de 20 minutos e não fecha processos. Mantenha perfis não homologados desabilitados na configuração.
O marcador `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag` impede abertura;
também respeita `docker-maintenance.flag`. Desabilitar a tarefa no Agendador
impede novas execuções automáticas, sem fechar janelas existentes.
Não executa antes do login, nem quando Windows está suspenso/desligado.

Teste offline: `powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\brave-startup.ps1`.
A validação real no Windows exige primeiro o plano e depois um login controlado.
