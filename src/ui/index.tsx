import type { ReactNode } from 'react'
import { AlertCircle, ChevronDown, Inbox, Loader2, SearchX } from 'lucide-react'

export type UiTone = 'ok' | 'info' | 'warning' | 'danger' | 'neutral'

export function PageHeader({
  kicker,
  title,
  subtitle,
  meta,
  actions,
  className = '',
}: {
  kicker?: string | undefined
  title: string
  subtitle?: string | undefined
  meta?: ReactNode | undefined
  actions?: ReactNode | undefined
  className?: string | undefined
}) {
  return (
    <div className={`af-page-header ${className}`.trim()}>
      <div className="af-page-header__copy">
        {kicker && <span className="af-page-header__kicker page-kicker">{kicker}</span>}
        <h1 className="af-page-header__title">{title}</h1>
        {subtitle && <p className="af-page-header__subtitle">{subtitle}</p>}
      </div>
      {(meta || actions) && (
        <div className="af-page-header__right">
          {meta && <div className="af-page-header__meta">{meta}</div>}
          {actions && <div className="af-page-header__actions">{actions}</div>}
        </div>
      )}
    </div>
  )
}

export function KpiGrid({
  columns = 4,
  ariaLabel,
  children,
  className = '',
}: {
  columns?: 3 | 4 | 5 | 6 | undefined
  ariaLabel: string
  children: ReactNode
  className?: string | undefined
}) {
  return (
    <section
      className={`af-kpi-grid af-kpi-grid--${columns} ${className}`.trim()}
      aria-label={ariaLabel}
    >
      {children}
    </section>
  )
}

export function KpiCard({
  label,
  value,
  sub,
  tone = 'neutral',
  icon,
  href,
  onClick,
  title,
}: {
  label: string
  value: ReactNode
  sub?: ReactNode | undefined
  tone?: UiTone | undefined
  icon?: ReactNode | undefined
  href?: string | undefined
  onClick?: (() => void) | undefined
  title?: string | undefined
}) {
  const cls = `af-kpi-card af-kpi-card--${tone}`
  const body = (
    <>
      <div className="af-kpi-card__head">
        <span className="af-kpi-card__label">{label}</span>
        {icon && (
          <span className="af-kpi-card__icon" aria-hidden="true">
            {icon}
          </span>
        )}
      </div>
      <strong className="af-kpi-card__value">{value}</strong>
      {sub && <span className="af-kpi-card__sub">{sub}</span>}
    </>
  )
  if (href) {
    return (
      <a href={href} className={`${cls} af-kpi-card--interactive`} title={title}>
        {body}
      </a>
    )
  }
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`${cls} af-kpi-card--interactive`}
        title={title}
      >
        {body}
      </button>
    )
  }
  return (
    <article className={cls} title={title}>
      {body}
    </article>
  )
}

export function SectionCard({
  id,
  title,
  subtitle,
  icon,
  badge,
  actions,
  ariaLabel,
  className = '',
  children,
}: {
  id?: string | undefined
  title: string
  subtitle?: string | undefined
  icon?: ReactNode | undefined
  badge?: ReactNode | undefined
  actions?: ReactNode | undefined
  ariaLabel?: string | undefined
  className?: string | undefined
  children: ReactNode
}) {
  return (
    <article
      id={id}
      className={`af-section-card ${className}`.trim()}
      aria-label={ariaLabel || title}
    >
      <div className="af-section-card__head">
        <div className="af-section-card__heading">
          <div className="af-section-card__title-row">
            {icon && (
              <span className="af-section-card__icon" aria-hidden="true">
                {icon}
              </span>
            )}
            <h2>{title}</h2>
            {badge}
          </div>
          {subtitle && <p className="af-section-card__subtitle">{subtitle}</p>}
        </div>
        {actions && <div className="af-section-card__actions">{actions}</div>}
      </div>
      <div className="af-section-card__body">{children}</div>
    </article>
  )
}

export function CollapsibleSection({
  title,
  subtitle,
  icon,
  meta,
  open,
  defaultOpen,
  onToggle,
  alert = false,
  ariaLabel,
  className = '',
  children,
}: {
  title: string
  subtitle?: string | undefined
  icon?: ReactNode | undefined
  meta?: ReactNode | undefined
  open?: boolean | undefined
  defaultOpen?: boolean | undefined
  onToggle?: ((isOpen: boolean) => void) | undefined
  alert?: boolean | undefined
  ariaLabel?: string | undefined
  className?: string | undefined
  children: ReactNode
}) {
  return (
    <details
      className={`af-collapsible ${alert ? 'af-collapsible--alert' : ''} ${className}`.trim()}
      open={open ?? defaultOpen}
      onToggle={onToggle ? (event) => onToggle(event.currentTarget.open) : undefined}
      aria-label={ariaLabel || title}
    >
      <summary className="af-collapsible__summary">
        <div className="af-collapsible__title">
          {icon && (
            <span className="af-collapsible__icon" aria-hidden="true">
              {icon}
            </span>
          )}
          <div className="af-collapsible__heading">
            <strong>{title}</strong>
            {subtitle && <small>{subtitle}</small>}
          </div>
        </div>
        <div className="af-collapsible__meta">
          {meta}
          <ChevronDown className="af-collapsible__chevron" size={16} aria-hidden="true" />
        </div>
      </summary>
      <div className="af-collapsible__body">{children}</div>
    </details>
  )
}

export function StatusBadge({
  tone = 'neutral',
  icon,
  title,
  className = '',
  children,
}: {
  tone?: UiTone | undefined
  icon?: ReactNode | undefined
  title?: string | undefined
  className?: string | undefined
  children: ReactNode
}) {
  return (
    <span className={`af-badge af-badge--${tone} ${className}`.trim()} title={title}>
      {icon && (
        <span className="af-badge__icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span>{children}</span>
    </span>
  )
}

export function EmptyState({
  kind = 'empty',
  icon,
  title,
  description,
  action,
  compact = false,
}: {
  kind?: 'empty' | 'filtered' | 'error' | 'loading' | undefined
  icon?: ReactNode | undefined
  title: string
  description?: string | undefined
  action?: ReactNode | undefined
  compact?: boolean | undefined
}) {
  const defaultIcon =
    kind === 'error' ? (
      <AlertCircle size={20} />
    ) : kind === 'filtered' ? (
      <SearchX size={20} />
    ) : kind === 'loading' ? (
      <Loader2 size={20} className="af-spin" />
    ) : (
      <Inbox size={20} />
    )
  return (
    <div
      className={`af-empty af-empty--${kind} ${compact ? 'af-empty--compact' : ''}`.trim()}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      <span className="af-empty__icon" aria-hidden="true">
        {icon || defaultIcon}
      </span>
      <div className="af-empty__copy">
        <strong>{title}</strong>
        {description && <p>{description}</p>}
      </div>
      {action && <div className="af-empty__action">{action}</div>}
    </div>
  )
}

export function ProgressBar({
  value,
  max,
  tone = 'ok',
  label,
  showText = false,
}: {
  value: number
  max: number
  tone?: UiTone | undefined
  label?: string | undefined
  showText?: boolean | undefined
}) {
  const safeMax = max > 0 ? max : 1
  const pct = Math.max(0, Math.min(100, Math.round((value / safeMax) * 100)))
  return (
    <div className="af-progress" aria-label={label}>
      <div
        className="af-progress__track"
        role="progressbar"
        aria-valuenow={value}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-label={label || `${pct}%`}
      >
        <span
          className={`af-progress__fill af-progress__fill--${tone}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {showText && <span className="af-progress__text">{pct}%</span>}
    </div>
  )
}

export function DataTableWrap({
  ariaLabel,
  className = '',
  children,
}: {
  ariaLabel: string
  className?: string | undefined
  children: ReactNode
}) {
  return (
    <div
      className={`table-wrap af-table-wrap ${className}`.trim()}
      role="region"
      aria-label={ariaLabel}
      tabIndex={0}
    >
      {children}
    </div>
  )
}
