/**
 * The lint banner, extracted so the contrast harness can render it.
 *
 * It was white-on-dark once: the background token name was invented
 * (`--dsw-alias-bg-l2`) and the fallback silently won. Anything styled here must
 * use only names that exist, and must be covered by scripts/visual-check.
 */
import { localizeLintHint, t, useLocale, type AppLocale } from './i18n'
import type { Finding } from './lint'

function humanRuleLabel(rule: string, locale: AppLocale): string {
  switch (rule) {
    case 'state-default-expression':
      return t('lint.rule.stateDefault', undefined, locale)
    case 'percentage-width-in-flex':
      return t('lint.rule.flexWidth', undefined, locale)
    case 'text-token-as-background':
      return t('lint.rule.background', undefined, locale)
    case 'conic-gradient':
      return t('lint.rule.chart', undefined, locale)
    case 'non-ascii-object-key':
      return t('lint.rule.fieldName', undefined, locale)
    case 'plain-formula':
      return t('lint.rule.formula', undefined, locale)
    case 'unreferenced':
      return t('lint.rule.unreferenced', undefined, locale)
    case 'parse':
    case 'type-mismatch':
    case 'excess-args':
    case 'unknown-component':
    case 'unknown-function':
    case 'missing-prop':
      return t('lint.rule.structure', undefined, locale)
    default:
      return t('lint.rule.suggestion', undefined, locale)
  }
}

export function LintNotice(props: {
  findings: Finding[]
  onFix: () => void
  hidden?: boolean
}) {
  const { findings, onFix, hidden } = props
  const locale = useLocale()
  if (hidden || findings.length === 0) return null
  return (
    <div
      data-openui-lint
      style={{
        fontSize: 12,
        marginTop: 8,
        padding: '8px 10px',
        borderRadius: 10,
        background: 'var(--dsw-alias-bg-layer-1, #f7f7f7)',
        color: 'var(--dsw-alias-label-primary, #0d0d0d)',
        border: '1px solid var(--dsw-alias-border-l2, #e5e5e5)',
      }}
    >
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ fontWeight: 600 }}>{t('lint.notice.title', { count: findings.length }, locale)}</span>
        <span style={{ color: 'var(--dsw-alias-label-caption, #8a8a8a)' }}>{humanRuleLabel(findings[0].rule, locale)}</span>
        <button
          type="button"
          onClick={onFix}
          style={{
            marginLeft: 'auto',
            fontSize: 12,
            padding: '4px 10px',
            borderRadius: 8,
            border: '1px solid var(--dsw-alias-border-l2, #ddd)',
            background: 'var(--dsw-alias-bg-base, #fff)',
            color: 'var(--dsw-alias-label-primary, #0d0d0d)',
            cursor: 'pointer',
          }}
        >
          {t('lint.notice.fixBtn', undefined, locale)}
        </button>
      </div>
      <ul style={{ margin: '6px 0 0 16px', padding: 0, color: 'var(--dsw-alias-label-secondary, #5a5a5a)' }}>
        {findings.slice(0, 3).map((f, i) => (
          <li key={i}>
            {locale === 'en' && /[\u4e00-\u9fa5]/.test(f.hint)
              ? localizeLintHint(f.rule, f.hint, locale)
              : f.hint}
          </li>
        ))}
      </ul>
    </div>
  )
}
