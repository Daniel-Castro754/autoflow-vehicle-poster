import type { DatabaseSync } from 'node:sqlite'
import { operationalRecommendations } from './operational-recommendations.ts'
import { profileSupervisionReport } from './profile-supervision.ts'
import { readInfrastructureReport } from './infrastructure-report.ts'

const labels: Record<string,string> = {
  open_result_conflict:'Conflitos de resultado', publication_uncertain:'Publicação incerta',
  manual_review:'Revisão manual', execution_error:'Erro de execução',
  missing_photos:'Fotos ausentes', incomplete_vehicle:'Cadastro incompleto', shared_photo:'Fotos coincidentes',
  no_eligible_profile:'Veículos sem perfil elegível', profile_disconnected:'Perfis desconectados',
  profile_stale:'Perfis sem presença recente', consumer_unknown:'Consumo não confirmado',
  consumer_operational_block:'Falha operacional do consumidor', profile_paused:'Perfis pausados',
  consumer_paused:'Consumidores pausados', queue_daily_limit:'Limite diário atingido',
  existing_pending_or_active:'Trabalho pendente ou em andamento', existing_confirmed_work:'Trabalho concluído registrado',
  existing_listing_guard:'Proteção de anúncio existente', recurrence_disabled:'Piloto recorrente desativado',
}
const units={jobs:'trabalho(s)',vehicles:'veículo(s)',profiles:'perfil(is)',configuration:'configuração'}
const priorities={review:'Revisão',attention:'Atenção',waiting:'Espera'}

// Fixed guidance and identifiers only; no model call, secret or arbitrary
// description. The daily report and on-demand command share the same logic.
const profileLabels:Record<string,string>={
  execution_or_review:'Execução/revisão',server_paused:'Pausa no servidor',
  presence_unconfirmed:'Presença não confirmada',session_check:'Verificar sessão AutoFlow',
  facebook_check:'Verificar Facebook',consumer_paused:'Pausa local',
  consumer_unknown:'Consumo não confirmado',operational_check:'Verificar operação',
  waiting:'Aguardando fila/regras',presence_confirmed:'Presença recente',
}
export function supervisorProfileLines(db:DatabaseSync,org:number,compact=false,now=Date.now()){
  const report=profileSupervisionReport(db,org,now)
  const counts=new Map<string,number>()
  for(const p of report.profiles)counts.set(p.state,(counts.get(p.state)||0)+1)
  const lines=['Perfis supervisionados: '+report.profiles.length+(report.truncated?' (limite da consulta)':'')+'.']
  for(const [state,label] of Object.entries(profileLabels)){
    const n=counts.get(state)||0
    if(n)lines.push(label+': '+n)
  }
  if(!compact){
    const relevant=report.profiles.filter(p=>!['waiting','presence_confirmed'].includes(p.state))
    for(const p of relevant.slice(0,5))lines.push('Perfil #'+p.id+': '+(profileLabels[p.state]||'Verificar')+'. '+p.guidance)
    if(relevant.length>5)lines.push('Outros perfis a verificar: '+(relevant.length-5)+'.')
  }
  lines.push('Presença não confirma login Facebook.')
  return lines
}
export function supervisorReport(db:DatabaseSync,org:number,compact=false,now=Date.now()) {
  const snapshot=operationalRecommendations(db,org,3)
  const maximum=compact?3:6
  const findings=snapshot.recommendations.slice(0,maximum)
  const lines=[
    '🔎 AutoFlow — supervisão operacional',
    readInfrastructureReport(org,now),
    'Piloto recorrente: '+(snapshot.recurringEnabled?'ativado':'desativado'),
    'Perfis elegíveis: '+snapshot.eligibleProfiles,
    'Veículos prontos: '+snapshot.readyVehicles+' · passam nas verificações iniciais: '+snapshot.passingInitialChecks,
    ...supervisorProfileLines(db,org,compact,now),
    ...(findings.length?[]:['Nenhum dos gargalos monitorados foi identificado nesta consulta.']),
  ]
  for(const finding of findings){
    const examples=finding.exampleIds.length?' (#'+finding.exampleIds.join(', #')+')':''
    lines.push(priorities[finding.severity]+': '+(labels[finding.code]||'Verificação operacional')+' — '+finding.count+' '+units[finding.unit]+examples)
    if(!compact)lines.push('Orientação: '+finding.instruction)
  }
  if(snapshot.recommendations.length>maximum)lines.push('Outros tipos de ocorrência: '+(snapshot.recommendations.length-maximum)+'. Consulte o painel'+(compact?' ou /supervisao':'')+'.')
  lines.push('Dados locais; contagens podem se sobrepor. Nenhuma ação foi executada.')
  return lines.join('\n')
}
