// Omit the optional field for the existing plan. Never silently turn an
// unknown value into an authorized destination choice.
export function publicationAudienceFields(form: FormData): {
  audienceMode?: 'marketplace_only'
} {
  const value = form.get('audienceMode')
  if (value === null || value === 'default') return {}
  if (value === 'marketplace_only') return { audienceMode: 'marketplace_only' }
  throw new Error('Modo de audiência desconhecido.')
}
