import { useEffect, useRef, useState } from 'react'
import type { ReactElement, Ref } from 'react'
import { getLanguage, t } from '../lib/i18n.js'
import { MAX_MODEL_GUARDS, isGuardModelId } from '../../../src/core/modelGuard.js'
import type { ModelGuards } from '../../../src/core/modelGuard.js'
import type { Provider } from '../../../src/sessions/settings.js'
import { providerPreset } from '../model/newAgent.js'
import type { ProviderCatalog } from '../model/types.js'
import type { GuardCheck } from '../model/health.js'
import { addCountry, canCheckNet, guardOff, countryLabel, exitRows, NET_CHECK_COOLDOWN_MS, refusedWarning, removeCountry, searchCountries, switchGuardMode, modelGuardRows, setModelGuard } from '../model/netGuard.js'
import type { GuardMode, GuardRule, GuardStash } from '../model/netGuard.js'

/** Раздел «Страж сети»: правило — в черновике (пишется по «Сохранить»), «Проверить сеть» — сразу. */
export interface NetGuardPanel {
  /** `settings.get` → `network.guard`. */
  rule: GuardRule
  /** `settings.get` → `network.modelGuards`; отсутствует у старого демона. */
  modelGuards?: ModelGuards
  modelGuardsClosed?: true
  /** Известные проверки выхода: `network.exits`, пункты `net.*` доктора, события `net.blocked`. */
  checks: readonly GuardCheck[]
  /** Идёт проверка (`doctor.run`). */
  checking: boolean
  onCheck(): void
}

/** Сколько найденных стран показывать под полем поиска. */
const FOUND_SHOWN = 8

function GuardRuleEditor({ id, rule, onChange, search }: {
  id: string; rule: GuardRule; onChange(rule: GuardRule): void; search?: Ref<HTMLInputElement>
}): ReactElement {
  const [q, setQ] = useState('')
  const [stash, setStash] = useState<GuardStash>({})
  const found = q.trim() ? searchCountries(q, rule.countries, FOUND_SHOWN) : []
  const add = (code: string): void => { onChange(addCountry(rule, code)); setQ('') }
  const mode = (m: GuardMode): void => {
    const next = switchGuardMode(rule, m, stash)
    setStash(next.stash)
    onChange(next.rule)
  }
  return (
    <div className="form-stack">
      <div className="guard-modes" role="radiogroup" aria-label={t("Режим стража")}>
        <label className="check">
          <input type="radio" name={`${id}-mode`} checked={rule.mode === 'deny'} data-testid={`${id}-mode-deny`} onChange={() => mode('deny')} />
          <span>{t("Запрещать страны из списка")}</span>
        </label>
        <label className="check">
          <input type="radio" name={`${id}-mode`} checked={rule.mode === 'allow'} data-testid={`${id}-mode-allow`} onChange={() => mode('allow')} />
          <span>{t("Разрешать только страны из списка")}</span>
        </label>
      </div>
      <div className="guard-chips" data-testid={`${id}-chips`} aria-label={t("Страны в списке")}>
        {rule.countries.map((c) => (
          <span key={c} className="guard-chip" data-testid={`${id}-chip`} data-code={c}>
            {countryLabel(c)}
            <button type="button" aria-label={t`Убрать ${countryLabel(c)}`} title={t("Убрать из списка")} data-testid={`${id}-chip-remove-${c}`}
              onClick={() => onChange(removeCountry(rule, c))}>×</button>
          </span>
        ))}
        {!rule.countries.length && <span className="note" data-testid={`${id}-empty`}>{t("список пуст")}</span>}
      </div>
      <label className="field" htmlFor={`${id}-search`}>
        <span className="lbl">{t("добавить страну")}</span>
        <input id={`${id}-search`} type="search" ref={search} value={q} placeholder={t("Германия, DE…")} autoComplete="off" data-guard-country-search data-testid={`${id}-search`}
          aria-controls={q.trim() ? `${id}-found` : undefined}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey) && found[0]) { e.preventDefault(); e.stopPropagation(); add(found[0]) }
            if (e.key === 'Escape' && q) { e.preventDefault(); e.stopPropagation(); setQ('') }
          }} />
      </label>
      {q.trim() !== '' && (
        <ul className="guard-found" id={`${id}-found`} data-testid={`${id}-found`}>
          {found.map((c) => (
            <li key={c}><button type="button" className="btn btn-ghost btn-sm" data-testid={`${id}-add-${c}`} onClick={() => add(c)}>{countryLabel(c)}</button></li>
          ))}
          {!found.length && <li className="note">{t("ничего не нашлось")}</li>}
        </ul>
      )}
    </div>
  )
}

export function NetGuardSection({ panel, rule, onChange }: {
  panel: NetGuardPanel
  /** Черновик правила. */
  rule: GuardRule
  onChange(r: GuardRule): void
}): ReactElement {
  const [coolUntil, setCoolUntil] = useState(0)
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!coolUntil) return
    const t = window.setTimeout(() => setTick((n) => n + 1), Math.max(0, coolUntil - Date.now()) + 50)
    return () => window.clearTimeout(t)
  }, [coolUntil])
  const rows = exitRows(rule, panel.checks)
  const warn = refusedWarning(rows, panel.modelGuards !== undefined)
  const newest = rows.reduce<string | null>((a, r) => (r.checkedAt && (!a || Date.parse(r.checkedAt) > Date.parse(a)) ? r.checkedAt : a), null)
  const canCheck = canCheckNet(panel.checking, coolUntil, Date.now())
  return (
    <section className="settings-sec" aria-labelledby="settings-guard-h" data-testid="settings-net-guard">
      <h3 id="settings-guard-h">{t("Страж сети")}</h3>
      <span className="note">{panel.modelGuards === undefined
        ? t('Перед ходом Пульт проверяет страну выхода тем путём, которым пойдёт агент. Если страну определить не удалось, ход блокируется. Изменения действуют со следующего хода.')
        : t('Пульт проверяет страну выхода перед каждым ходом. Общее правило действует, если для модели или провайдера не задано подходящее правило. Изменения применяются со следующего хода.')}</span>
      {panel.rule.mode === 'allow' && !panel.rule.countries.length && (
        <div className="upd-state upd-warn" role="alert" data-testid="guard-closed">
          <span className="grow">{panel.modelGuards === undefined
            ? t('Сейчас все ходы запрещены: в config.json режим «Разрешать только» без стран. Добавь страну и сохрани — или выбери «Запрещать страны из списка».')
            : t('Общее правило блокирует ходы: добавь разрешённую страну или смени режим и сохрани.')}</span>
        </div>
      )}
      {!panel.modelGuardsClosed && guardOff(rule) && (
        <div className="upd-state upd-warn" role="status" data-testid="guard-off">
          <span className="grow">{panel.modelGuards === undefined
            ? t('Страж выключен: список запрета пуст — ходы пойдут из любой известной страны (неизвестная — по-прежнему отказ).')
            : t('Общее правило пропускает выход из любой известной страны.')}</span>
        </div>
      )}
      <GuardRuleEditor id="guard" rule={rule} onChange={onChange} />
      {panel.modelGuards !== undefined && <h4 className="guard-subtitle">{t('Проверка общего правила')}</h4>}
      <div className="guard-exits" data-testid="guard-exits" role="status">
        {rows.map((r) => (
          <div key={r.provider} className={`guard-exit ${r.ok === null ? 't-mut' : r.ok ? 't-ok' : 't-fail'}`} data-testid={`guard-exit-${r.provider}`}
            data-ok={r.ok === null ? 'unknown' : String(r.ok)}>{r.text}</div>
        ))}
      </div>
      {warn && <div className="upd-state upd-warn" role="alert" data-testid="guard-warning"><span className="grow">{warn}</span></div>}
      <div className="upd-actions">
        <span className="note" data-testid="guard-checked">{newest ? t`проверено ${new Date(newest).toLocaleTimeString(getLanguage() === 'ru' ? 'ru' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}` : t('выход ещё не проверялся')}</span>
        <span className="grow" />
        <button type="button" className="btn btn-sm" disabled={!canCheck} data-testid="guard-check"
          onClick={() => { setCoolUntil(Date.now() + NET_CHECK_COOLDOWN_MS); panel.onCheck() }}>
          {panel.checking ? t('Проверяю…') : t('Проверить сеть')}
        </button>
      </div>
    </section>
  )
}

const GUARD_PROVIDERS = { claude: 'Claude', codex: 'Codex', zcode: 'ZCode' } satisfies Record<Provider, string>

function ruleSummary(rule: GuardRule): string {
  const countries = rule.countries.join(', ')
  if (rule.mode === 'allow') return countries ? t`Разрешены: ${countries}` : t('Добавь разрешённую страну')
  return countries ? t`Запрещены: ${countries}` : t('Любая известная страна')
}

export function ModelGuardSection({ rules, catalog, onChange, repair }: {
  rules: ModelGuards; catalog: ProviderCatalog | null; onChange(rules: ModelGuards): void
  repair?: { reset: boolean; onReset(): void }
}): ReactElement {
  const [provider, setProvider] = useState<Provider>('claude')
  const [id, setId] = useState('')
  const [editing, setEditing] = useState<{ provider: Provider; id: string } | null>(null)
  const countrySearch = useRef<HTMLInputElement>(null)
  const modelInput = useRef<HTMLInputElement>(null)
  const providerSelect = useRef<HTMLSelectElement>(null)
  const rows = modelGuardRows(rules)
  const active = editing && rows.find(row => row.provider === editing.provider && row.id === editing.id)
  const providerWide = provider === 'zcode'
  const targetId = providerWide ? '*' : id
  const duplicate = rows.some(row => row.provider === provider && row.id === targetId)
  const options = providerWide ? [] : providerPreset(provider, null, catalog).models.filter(model => model !== '*' && isGuardModelId(model) && !rows.some(row => row.provider === provider && row.id === model))
  const ruleCount = Object.values(rules).reduce((total, group) => total + Object.keys(group).length, 0)
  const error = ruleCount >= MAX_MODEL_GUARDS ? t`Достигнут лимит правил для моделей (${MAX_MODEL_GUARDS}).`
    : duplicate ? (providerWide ? t('Для всех моделей ZCode уже есть правило.') : t('Для этой модели уже есть правило.'))
      : id && (!isGuardModelId(id) || id === '*') ? t('Введи точный ID модели без пробелов по краям.') : null
  useEffect(() => { if (editing) countrySearch.current?.focus() }, [editing])
  useEffect(() => { if (repair?.reset) providerSelect.current?.focus() }, [repair?.reset])
  const add = (): void => {
    if (!targetId || error) return
    onChange(setModelGuard(rules, provider, targetId, { mode: 'allow', countries: [] }))
    setEditing({ provider, id: targetId })
    setId('')
  }
  const remove = (target: { provider: Provider; id: string }): void => {
    onChange(setModelGuard(rules, target.provider, target.id, null))
    setEditing(null)
    if (providerWide) providerSelect.current?.focus()
    else modelInput.current?.focus()
  }
  return (
    <section className="settings-sec guard-models" aria-labelledby="guard-models-title" data-testid="settings-model-guards">
      <h4 id="guard-models-title" className="guard-subtitle">{t('Правила для моделей')}</h4>
      {repair && <div className="upd-state upd-warn" role="alert" data-testid="guard-model-repair">
        <span className="grow">{repair.reset ? t('Сохрани настройки, чтобы применить изменения.') : t('В config.json повреждены правила для моделей. Страж блокирует ходы, пока их не исправить.')}</span>
        <button type="button" className="btn btn-sm" disabled={repair.reset} onClick={() => { setEditing(null); repair.onReset() }}>{t('Очистить правила моделей')}</button>
      </div>}
      {(!repair || repair.reset) && <>
        <p className="note guard-model-note" id="guard-model-id-help">{providerWide
          ? t('Модель ZCode выбирает аккаунт. Правило применяется ко всем моделям ZCode.')
          : t('Укажи ID модели как в настройках чата. Регистр букв и псевдонимы учитываются точно.')}</p>
        <div className="guard-model-fields">
          <label className="field" htmlFor="guard-model-provider">
            <span className="lbl">{t('Провайдер')}</span>
            <select id="guard-model-provider" ref={providerSelect} data-testid="guard-model-provider" value={provider} onChange={(e) => { setProvider(e.target.value as Provider); setId('') }}>
              {Object.entries(GUARD_PROVIDERS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          {providerWide ? <p className="field" data-testid="guard-model-provider-wide">
            <span className="lbl">{t('Область правила')}</span>
            <span>{t('Все модели ZCode')}</span>
          </p> : <label className="field" htmlFor="guard-model-id">
            <span className="lbl">{t('ID модели')}</span>
            <input ref={modelInput} className="mono" id="guard-model-id" list="guard-model-options" data-testid="guard-model-id"
              autoCapitalize="off" autoComplete="off" spellCheck={false} value={id} onChange={e => setId(e.target.value)}
              aria-invalid={!!id && !!error} aria-describedby={error ? 'guard-model-id-help guard-model-id-error' : 'guard-model-id-help'} />
            <datalist id="guard-model-options">{options.map(model => <option value={model} key={model} />)}</datalist>
          </label>}
          <button type="button" className="btn btn-sm" data-testid="guard-model-add" disabled={!targetId || !!error} onClick={add}>{t('Добавить правило')}</button>
        </div>
        {error && <span className="err" id="guard-model-id-error" role="status">{error}</span>}
        {!!rows.length && (
          <ul className="guard-model-rules">
            {rows.map(row => {
              const open = active === row
              const brand = GUARD_PROVIDERS[row.provider]
              const hasProviderFallback = row.id !== '*' && Object.hasOwn(rules[row.provider] ?? {}, '*')
              return <li key={JSON.stringify([row.provider, row.id])} data-testid="guard-model-row" data-provider={row.provider} data-model={row.id}>
                <div className="guard-model-row">
                  <div className="guard-model-label">
                    <span>{row.id === '*' ? t`Все модели ${brand}` : <>{brand} · <code>{row.id}</code></>}</span>
                    <span className="note">{ruleSummary(row.rule)}</span>
                  </div>
                  <button type="button" className="btn btn-sm" data-testid="guard-model-edit" aria-expanded={open} aria-controls={open ? 'guard-model-editor' : undefined}
                    aria-label={row.id === '*' ? t`Настроить правило для всех моделей ${brand}` : t`Настроить правило для ${brand} ${row.id}`}
                    onClick={() => setEditing(open ? null : row)}>{t('Настроить')}</button>
                </div>
                {open && <div className="form-stack guard-model-editor" id="guard-model-editor" data-testid="guard-model-editor">
                  <GuardRuleEditor id="guard-model" rule={row.rule} search={countrySearch} onChange={rule => onChange(setModelGuard(rules, row.provider, row.id, rule))} />
                  <button type="button" className="btn btn-sm" data-testid="guard-model-remove" onClick={() => remove(row)}>{hasProviderFallback ? t('Вернуть правило провайдера') : t('Вернуть общее правило')}</button>
                </div>}
              </li>
            })}
          </ul>
        )}
      </>}
    </section>
  )
}
