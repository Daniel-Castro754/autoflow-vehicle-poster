# Extension Core — pesquisa e primeira etapa

Base examinada: af95b6d, seletores 2026.12.6, Manifest V3. PR #259 mantido independente.

## Decisão

Começar por diagnóstico offline e testes de evidência. Não mudar comportamento operacional, permissões, publicações, filas, leases, fencing, recuperação ou o Design System. Nenhum pacote externo é incorporado nesta etapa.

A extensão usa scripts clássicos locais e o build copia a pasta extension. O content script tem aproximadamente 6,5 mil linhas, e o service worker 2,6 mil. Playwright 1.65.1 já é dependência de desenvolvimento. Um bundler dedicado não está presente no build da extensão.

## Referências auditadas

- [DOM Accessibility API](https://github.com/eps1lon/dom-accessibility-api) — MIT. Algoritmo AccName em JS/TS; testes WPT. Laboratório de acessibilidade; não prova valor selecionado ou autorização.
- [DOM Testing Library](https://github.com/testing-library/dom-testing-library) — MIT. Consultas por papel/nome, utiliza API de acessibilidade. Testes; DOM simulado não reproduz toda a renderização.
- [Playwright](https://github.com/microsoft/playwright) — Apache-2.0. Runner e drivers de navegador. Já instalado; fixtures locais, não incluir no bundle MV3.
- [OpenPicker](https://github.com/usertour/openpicker) — MIT. Extensão, protocolo, SDK, Finder e WXT. Referência de inspeção manual; revisar permissões e mensagens.
- [Finder](https://github.com/antonmedv/finder) — MIT. Gerador CSS. Diagnóstico; unicidade não prova estabilidade nem identidade.
- [SelectorGadget](https://github.com/cantino/selectorgadget) — MIT. Inspetor CSS e bookmarklet. Referência histórica; não reutilizar código legado sem revisão.
- [Puppeteer Replay](https://github.com/puppeteer/replay) — Apache-2.0. Parser e reprodução de gravações. Testes de páginas locais; redundância possível com Playwright.
- [Web Vitals](https://github.com/GoogleChrome/web-vitals) — Apache-2.0. Métricas de experiência, PerformanceObserver. Referência de observabilidade; não mede isoladamente custo da extensão.
- [Web Vitals Extension](https://github.com/GoogleChrome/web-vitals-extension) — Apache-2.0. Extensão de métricas. Arquivada em 2025; não adotar como dependência.
- [Playwright Injected](https://github.com/kolodny/playwright-injected) — Não confirmada. Empacotamento de código injetado. Não incorporar; risco de licença e APIs internas.
- [WXT](https://github.com/wxt-dev/wxt) — MIT. Entrypoints, build e manifesto gerado. Referência arquitetural; migração não justificada nesta fase.

Licenças verificadas nos metadados dos repositórios; não equivale a uma auditoria completa de dependências transitivas. MIT requer preservação do aviso de copyright e licença. Apache-2.0 exige licença, avisos aplicáveis, NOTICE quando existente e indicação de arquivos modificados. Nenhum código externo foi copiado.

Compatibilidade efetiva Chromium/Brave, tamanho do bundle, CPU e memória permanecem não medidos. O README do Web Vitals informa aproximadamente 3 KB comprimidos com Brotli para a biblioteca, não para um bundle do AutoFlow. A presença de suporte MV3 no WXT não valida uma migração. Código remoto executável não é permitido pelo MV3: https://developer.chrome.com/docs/extensions/develop/migrate/remote-hosted-code.

## Arquitetura proposta

- dom-inspector: inspeção manual e somente leitura, exportação sanitizada; sem credenciais ou conteúdo pessoal.
- semantic-engine: laboratório de nomes acessíveis, papéis e estados em fixtures locais; separar identificação de autorização.
- validation-engine: contratos conservadores, rejeição de provas ausentes, contraditórias ou obsoletas; preservar regras existentes.
- performance-monitor: coleta experimental em ambiente local com relógio monotônico, contadores e limites de memória; sem telemetria remota.
- execution-lifecycle: manter a máquina de estados central atual; auditar eventos de lease, fencing e reconciliação sem mudar despacho.
- diagnostics: esquema versionado, vocabulário fechado e limites; nunca registrar tokens, HTML bruto, URLs pessoais ou fotos.
- regression-fixtures: páginas locais e dados inventados, sem conexão com redes sociais.

## Protocolo de benchmark

Executar baseline e candidato em mesma máquina, navegador, versão, conjunto de fixtures e configuração. Registrar commit, versão do runtime, sistema operacional, hardware, modo de execução e aquecimento. Alternar ordem A/B e usar no mínimo 30 pares distintos por cenário. Oráculo de correção independente do algoritmo. Medir tempo monotônico, CPU quando disponível, consultas DOM, long tasks e variação de heap quando mensurável; valores ausentes são desconhecidos, não zero. Separar espera externa, processamento local, comunicação e reconciliação. Para memória, uma diferença de heap não equivale a pico nem prova vazamento. Long tasks não identificam automaticamente o responsável. Não comparar relógios de contextos diferentes sem alinhamento.

Cenários locais propostos: nomes repetidos, ocultos, rótulo sem valor, desabilitados, DOM recriado, referências desconectadas, identidade contraditória, seleção perdida e transição incompleta. Incluir resultados corretos e incorretos deliberadamente para testar o oráculo. Nenhuma interação real com plataformas externas.

Aceitação proposta: zero falso positivo e zero erro no candidato para promoção; nenhuma regressão por amostra. Avaliar mediana e p95 somente depois da correção. Repetir resultados instáveis. Uma melhoria temporal isolada não aprova a alteração. Bundle e permissões só podem mudar em PR posterior com justificativa e revisão. Não aumentar limites operacionais.

## Entrega inicial

O utilitário offline de resumo de benchmark valida os pares, agrega mediana e p95 por métrica e rejeita promoção de candidatos com resultados incorretos. Os testes usam entradas sintéticas, não medições reais. Não altera a extensão nem executa ações em páginas. O benchmark comparativo de implementações, fixtures Chromium/Brave, auditoria de dependências e instrumentação experimental ainda são próximos estágios.

Comandos:

- npm run test:extension-benchmark-summary
- node scripts/extension-benchmark-summary.mjs arquivo-de-medicoes.json

Formato: objeto com arrays baseline e candidate. Cada linha tem scenario, sampleId, result (correct, false_positive, false_negative ou error), durationMs obrigatório, e cpuMs, heapDeltaBytes, domQueries, longTasks opcionais. Use valores numéricos finitos, métricas não disponíveis omitidas, IDs sintéticos. O resultado de segurança é apenas uma verificação sobre o oráculo fornecido, não prova autorização ou homologação.

## Laboratório local — segunda etapa

O arquivo tests/visual/extension-core-lab.spec.ts acrescenta duas verificações ao E2E existente:

- Nomes ambíguos, elementos ocultos, controles desabilitados, rótulo sem valor, identidade contraditória, referência desconectada, seleção perdida e etapa ocupada sem controles.
- Coleta de 30 medições por cenário de 1, 20 e 100 elementos sintéticos (90 no total), com relógio monotônico, contagem de consultas, janela de observação de long tasks e variação de heap quando a API estiver disponível.

A duração medida no processo de teste inclui comunicação do driver; não representa latência do servidor AutoFlow. A janela de long tasks pode incluir processamento alheio à consulta. As medições são anexadas ao resultado do teste em JSON. Não há comparação A/B com código operacional nesta etapa: este é um teste de instrumentação, não um benchmark de melhoria. As fixtures usam somente HTML inventado, sem navegação externa; a rede da página é bloqueada. Nenhuma função de seleção ou publicação do AutoFlow é chamada.

Executar isoladamente:

`npm run test:e2e -- extension-core-lab.spec.ts`

O arquivo de medições contém valores nulos quando não disponíveis. Antes de utilizar o resumo comparativo, omitir essas métricas opcionais e gerar os pares baseline/candidate com oráculo independente. Não promover a instrumentação ao runtime da extensão sem uma revisão separada de privacidade, custo e segurança.

## Contrato de evidências — terceira etapa

O módulo tests/helpers/extension-evidence-contract.mjs é um protótipo puro para fixtures inventadas. Ele recebe expectativas independentes e um snapshot de teste, verifica vínculo com a fixture e revisão, e exige identidade observada, valor exato, controles conectados, visíveis, habilitados e estáveis. Estados desconhecidos, duplicidades, elementos ausentes ou extras e transições incompletas resultam em reprovação.

O resultado só descreve a consistência de dados fornecidos ao laboratório. Não comprova a procedência das observações, não equivale a autorização e não pode liberar publicação. Nenhuma função do runtime da extensão importa esse módulo. A coleta real, vínculo de comando e documento, permissões e reconciliação continuam sujeitos às políticas existentes.

Os testes incluem um cenário sintético de 20 controles, com uma variante de três observações ausentes, além de divergência de identidade, revisão obsoleta, valores incorretos, estados desconhecidos e duplicidades. Não há acesso a redes sociais nem a dados de produção.

Executar: `npm run test:extension-evidence-contract`.

A branch desta etapa parte do commit de formatação 27b9821 do PR #262 para evitar reintroduzir a falha conhecida. A integração depende da aprovação e integração do PR #262. Não é uma alteração operacional nem uma homologação do Extension Core.

## Evidências coletadas em navegador — quarta etapa

O laboratório usa o contrato de evidência com 20 checkboxes de uma página inventada e compara duas leituras consecutivas. Exercita a ausência de três controles e a mudança de valor e estado habilitado. A identidade é um atributo definido pela própria fixture, não uma prova de identidade externa. A estabilidade entre duas leituras não garante estabilidade futura. O teste não chama o executor, não clica em destinos e não usa redes sociais.

O CI passa a disponibilizar o JSON das 90 amostras do teste de instrumentação como artefato extension-core-local-measurements, inclusive em execuções aprovadas. Somente o arquivo de medições sintéticas é incluído nesse novo artefato. Não se trata de um benchmark A/B da extensão operacional.

O diagnóstico de formatação passa a mostrar as diferenças de todos os arquivos rastreados, sem fazer commit nem aprovar automaticamente o check. A regra de formatação continua obrigatória.
