import { Check, RotateCcw } from 'lucide-react'
import {
  DEFAULT_THEME_ID,
  OFFICIAL_THEMES,
  THEME_CATEGORIES,
  type OfficialThemeId,
  type ThemeId,
} from './themes'

export function ThemeSelector({
  activeThemeId,
  onSelectTheme,
  onResetDefault,
}: {
  activeThemeId: ThemeId
  onSelectTheme: (id: OfficialThemeId) => void
  onResetDefault: () => void
}) {
  const isDefault = activeThemeId === DEFAULT_THEME_ID

  return (
    <div className="theme-gallery" aria-label="Catálogo de paletas de tema">
      <div className="theme-gallery__head">
        <div>
          <h3>Paletas oficiais do AutoFlow</h3>
          <p>
            Escolha entre 10 identidades visuais com contraste WCAG AA. A aplicação é instantânea e
            salva neste navegador.
          </p>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={isDefault}
          onClick={onResetDefault}
          aria-label="Restaurar tema padrão AutoFlow Original"
        >
          <RotateCcw size={14} aria-hidden="true" />
          Restaurar padrão
        </button>
      </div>

      {THEME_CATEGORIES.map((category) => {
        const items = OFFICIAL_THEMES.filter((theme) => theme.category === category.id)
        if (!items.length) return null
        return (
          <section
            key={category.id}
            className="theme-category"
            aria-label={`Categoria de temas: ${category.title}`}
          >
            <h4 className="theme-category__title">{category.title}</h4>
            <div className="theme-cards-grid">
              {items.map((theme) => {
                const selected = activeThemeId === theme.id
                const s = theme.swatches
                return (
                  <button
                    key={theme.id}
                    type="button"
                    data-theme-option={theme.id}
                    aria-pressed={selected}
                    className={`theme-card ${selected ? 'is-active' : ''}`}
                    onClick={() => onSelectTheme(theme.id)}
                  >
                    <div
                      className="theme-card__preview"
                      aria-hidden="true"
                      style={{ background: s.bg, borderColor: s.border }}
                    >
                      <div
                        className="theme-card__preview-side"
                        style={{ background: s.sidebarBg, borderColor: s.sidebarBorder }}
                      >
                        <span
                          className="theme-card__preview-dot"
                          style={{ background: s.sidebarAccent }}
                        />
                        <span
                          className="theme-card__preview-dot"
                          style={{ background: s.border, opacity: 0.7 }}
                        />
                        <span
                          className="theme-card__preview-dot"
                          style={{ background: s.border, opacity: 0.45 }}
                        />
                      </div>
                      <div className="theme-card__preview-main">
                        <div className="theme-card__preview-bar">
                          <span
                            className="theme-card__preview-title"
                            style={{ background: s.text, opacity: 0.78 }}
                          />
                          <span
                            className="theme-card__preview-btn"
                            style={{ background: s.primary }}
                          />
                        </div>
                        <div
                          className="theme-card__preview-panel"
                          style={{ background: s.surface, borderColor: s.border }}
                        >
                          <div className="theme-card__preview-lines">
                            <span style={{ background: s.text, opacity: 0.65, width: '90%' }} />
                            <span style={{ background: s.muted, opacity: 0.55, width: '68%' }} />
                          </div>
                          <div className="theme-card__preview-pills">
                            <i style={{ background: s.success }} />
                            <i style={{ background: s.info }} />
                            <i style={{ background: s.warning }} />
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="theme-card__head">
                      <span className="theme-card__name">
                        {theme.name}
                        {theme.isDefault ? ' (padrão)' : ''}
                      </span>
                      {selected && (
                        <span className="theme-card__active">
                          <Check size={11} aria-hidden="true" />
                          Ativo
                        </span>
                      )}
                    </div>

                    <p className="theme-card__desc">{theme.description}</p>

                    <div className="theme-card__swatches" aria-hidden="true">
                      <span className="theme-card__swatch" style={{ background: s.bg }} />
                      <span className="theme-card__swatch" style={{ background: s.surface }} />
                      <span className="theme-card__swatch" style={{ background: s.primary }} />
                      <span className="theme-card__swatch" style={{ background: s.success }} />
                      <span className="theme-card__swatch" style={{ background: s.info }} />
                      <span className="theme-card__mode">
                        {theme.mode === 'dark' ? 'Escuro' : 'Claro'}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
