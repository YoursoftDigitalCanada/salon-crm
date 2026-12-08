import { useMemo, useState } from 'react'
import Icon from '../components/Icon'
import { PageHead, Segmented, Select } from '../components/ui'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'
import { useAuth } from '../app/auth'
import { api } from '../lib/api'
import { CommissionsPage } from './analytics/Commissions'
import { BUILT_IN } from './analytics/builtIn'
import { PRESETS, rangeFor, todayIn } from './analytics/report'
import { PLUGGED } from './analytics/plugged'
import { visibleSections } from './analytics/sections'
import { useNav } from './clients/data'
import '../styles/pages/analytics.css'


/**
 * /analytics: the reports (PLAN.md §2K) for owners and managers, a tab per area (overview, sales, team, clients,
 * marketing, register; other sections plug in from pages/analytics/sections/); /analytics/commissions: the commission
 * report, which is all a stylist (reports.own) sees.
 */
export default function Analytics({ param }) {
  const { can } = useAuth()
  if (param === 'commissions' || !can('reports.all')) return <CommissionsPage />
  return <Reports tab={param || 'overview'} />
}

function Reports({ tab }) {
  const { t } = useTranslation()
  const { go } = useNav()
  const { can, hasModule, session } = useAuth()
  const [preset, setPreset] = useState('30d')
  const [branchId, setBranchId] = useState('')
  const timezone = session?.tenant?.timezone ?? 'UTC'
  const range = useMemo(() => rangeFor(preset, todayIn(timezone)), [preset, timezone])
  const branches = useQuery({ queryKey: ['settings', 'branches'], queryFn: () => api('/branches').then((r) => r.data), staleTime: 300_000 })
  const branchList = (branches.data ?? []).filter((b) => !b.deletedAt)
  const sections = useMemo(() => visibleSections(BUILT_IN, PLUGGED, can, hasModule), [can, hasModule])
  const current = sections.find((s) => s.id === tab) ?? sections[0]
  const params = { ...range, branchId: branchId || null }
  const Section = current?.Component

  return (
    <div className="analytics">
      <PageHead title={t('analytics.title')} eyebrow={t('analytics.eyebrow')} sub={t('analytics.sub')}>
        <button type="button" className="btn outline" onClick={() => go('analytics', 'commissions')}>
          <Icon name="pie" size={17} /> {t('commissions.title')}
        </button>
        {branchList.length > 1 ? (
          <Select
            label={t('analytics.branch')}
            icon="building"
            value={branchId}
            onChange={setBranchId}
            options={[{ value: '', label: t('analytics.allBranches') }, ...branchList.map((b) => ({ value: b.id, label: b.name }))]}
          />
        ) : null}
        <Segmented items={PRESETS.map((p) => ({ value: p, label: t(`analytics.presets.${p}`) }))} value={preset} onChange={setPreset} label={t('analytics.range')} />
      </PageHead>

      {sections.length > 1 ? (
        <Segmented
          className="an-tabs"
          items={sections.map((s) => ({ value: s.id, label: t(s.labelKey) }))}
          value={current?.id}
          onChange={(id) => go('analytics', id === 'overview' ? '' : id)}
          label={t('analytics.sections')}
        />
      ) : null}

      {Section ? <Section key={current.id} range={range} branchId={params.branchId} /> : null}
    </div>
  )
}
