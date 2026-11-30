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

Quando um único perfil configurado ficar offline enquanto outros perfis do Brave permanecem abertos, existem dois modos opt-in — ambos **sem encerrar ou reiniciar processos Brave**:

1. **Execução pontual direcionada (manual/diagnóstico):**

```powershell
# 1. Conferir o plano somente leitura (não abre janelas):
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-brave-session.ps1 -PlanOnly -Recovery -TargetProfileId <ID> -AllowIndividualProfileLaunch

# 2. Executar somente se o plano retornar state="eligible" para o perfil alvo:
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-brave-session.ps1 -Recovery -TargetProfileId <ID> -AllowIndividualProfileLaunch
```

2. **Integração periódica via `brave-startup.json` + tarefa agendada (opt-in):**

Para permitir que a tarefa periódica (`install-brave-recovery-task.ps1 -Enable`, que executa `start-brave-session.ps1 -Recovery`) também recupere perfis individuais comprovadamente ausentes enquanto outros perfis permanecem abertos no Brave, adicione explicitamente `"individualProfileRecovery": true` (booleano estrito) no nível raiz de `%LOCALAPPDATA%\AutoFlow\brave-startup.json`. Sem esse opt-in explícito, a tarefa periódica continua atuando apenas quando nenhum processo Brave está em execução (`browser_already_running`).

Regras de segurança obrigatórias da recuperação individual (pontual e periódica):

- Valida mapeamento único em `brave-startup.json`, `Local State` e SQLite.
- **Não interpreta ausência de heartbeat isoladamente como prova de janela fechada**: além de exigir última comunicação mais antiga que 5 minutos (`profile_still_online`), inspeciona em modo somente leitura `Local State` (`profile.last_active_profiles`) e linhas de comando ativas de `brave.exe`. Se o diretório do perfil ainda constar como ativo, bloqueia com `profile_window_possibly_open`.
- Consulta `central_executor_presence` (somente leitura) e bloqueia se houver pausa local (`local_paused`) ou necessidade de autenticação / verificação de segurança externa no Facebook (`auth_or_security_required`).
- Recusa abrir janela se houver trabalho ativo (`filling`), em revisão (`awaiting_confirmation`), comando central ativo (`central_execution_commands`), pausa no servidor (`server_paused`), política global/perfil desautorizada ou flag de manutenção (`brave-maintenance.flag` / `docker-maintenance.flag`).
- Respeita o cooldown persistente de 20 minutos (`brave-recovery-attempt.json`) e mutex local (`Local\AutoFlowBraveStartup`).
- **Nunca** utiliza `Stop-Process`, nunca reinicia o navegador e não trata abertura de janela como autorização automática de login ou publicação.

Confira `start-brave-session.ps1 -PlanOnly -Recovery` e `install-brave-recovery-task.ps1 -PlanOnly` antes de instalar `install-brave-recovery-task.ps1 -Enable` após homologação explícita. Mantenha perfis não homologados desabilitados na configuração.
O marcador `%LOCALAPPDATA%\AutoFlow\brave-maintenance.flag` impede abertura;
também respeita `docker-maintenance.flag`. Desabilitar a tarefa no Agendador
impede novas execuções automáticas, sem fechar janelas existentes.
Não executa antes do login, nem quando Windows está suspenso/desligado.

Teste offline: `powershell -NoProfile -ExecutionPolicy Bypass -File .\tests\brave-startup.ps1`.
A validação real no Windows exige primeiro o plano e depois um login controlado.
