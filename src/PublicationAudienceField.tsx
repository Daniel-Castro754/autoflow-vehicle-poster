import { FieldLabel } from './HelpTip'

export function PublicationAudienceField() {
  return (
    <label>
      <FieldLabel help="Escolha explícita apenas para este novo trabalho. Não altera os destinos dos trabalhos existentes.">
        Destinos da publicação
      </FieldLabel>
      <select name="audienceMode" defaultValue="default">
        <option value="default">Plano padrão (configurações e destinos autorizados)</option>
        <option value="marketplace_only">Somente Marketplace (sem grupos)</option>
      </select>
      <small>
        A opção exclusiva exige gerenciamento central. A autorização, as permissões e a prevenção
        de duplicidade continuam obrigatórias.
      </small>
    </label>
  )
}
