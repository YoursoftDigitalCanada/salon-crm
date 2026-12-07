import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Alert, useErrorText } from '../../auth/kit'
import { Card, Chip, Empty, Icon, Modal, PageHead, SearchInput, Segmented } from '../../components/typed'
import { api } from '../../lib/api'
import { useNav } from '../clients/data'
import { type GiftCard, type GiftCardDetail } from './data'
import { useMoney } from './money'

// Under 'sales': a sale anywhere (sales.changed) can sell or spend a card, so the list refreshes with it.
const KEY = ['sales', 'gift-cards'] as const
const FILTERS = ['all', 'active', 'used_up', 'refunded'] as const
type Filter = (typeof FILTERS)[number]
const TONE: Record<GiftCard['status'], string> = { active: 'green', used_up: 'muted', refunded: 'red' }

/**
 * Gift cards (PLAN.md §2G "gift cards"): every card sold at the till, newest first, with what it was sold for, what it
 * still holds, who bought it and on which invoice; found by its code or the buyer. A card opens to what it paid for.
 * Cards are only made by selling them at the till ("Sell a gift card"), so each one is paid for and in the drawer.
 */
export function GiftCardsPage() {
  const { t } = useTranslation()
  const { go } = useNav()
  const errorText = useErrorText()
  const money = useMoney()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [open, setOpen] = useState<string | null>(null)
  const list = useQuery({
    queryKey: [...KEY, search.trim(), filter],
    queryFn: () => {
      const p = new URLSearchParams()
      if (search.trim()) p.set('q', search.trim())
      if (filter !== 'all') p.set('status', filter)
      return api<{ data: GiftCard[] }>(`/gift-cards?${p}`).then((r) => r.data)
    },
    placeholderData: keepPreviousData,
  })
  const rows = list.data ?? []
  const day = useDay()

  return (
    <>
      <PageHead title={t('pos.giftCards.title')} sub={t('pos.giftCards.sub')}>
        <button type="button" className="btn ghost" onClick={() => go('pos')}>
          <Icon name="arrowLeft" size={16} /> {t('pos.history.back')}
        </button>
      </PageHead>
      <Card className="pos-coupons" aria-label={t('pos.giftCards.title')}>
        <div className="pos-coupons-head">
          <SearchInput value={search} onChange={setSearch} placeholder={t('pos.giftCards.search')} />
          <Segmented label={t('pos.giftCards.show')} size="sm" value={filter} onChange={setFilter} items={FILTERS.map((f) => ({ value: f, label: t(`pos.giftCards.filter.${f}`) }))} />
        </div>
        {list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : null}
        {rows.length ? (
          <ul className="pos-coupon-list" aria-label={t('pos.giftCards.list')}>
            {rows.map((c) => (
              <li key={c.id}>
                <button type="button" className="pos-coupon-row" data-testid="gift-card-row" onClick={() => setOpen(c.code)}>
                  <span className="pos-coupon-code">
                    <strong>{c.code}</strong>
                    <Chip tone={TONE[c.status]} dot>
                      {t(`pos.giftCards.status.${c.status}`)}
                    </Chip>
                  </span>
                  <span className="pos-coupon-what">
                    {t('pos.giftCards.holds', { balance: money(c.balance), initial: money(c.initialAmount) })}
                    {c.client ? <span className="muted"> · {t('pos.giftCards.boughtBy', { name: c.client.name })}</span> : null}
                  </span>
                  <span className="muted pos-coupon-when">{[c.invoiceNo, day(c.createdAt)].filter(Boolean).join(' · ')}</span>
                  <span />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <Empty
            icon="gift"
            title={list.isSuccess ? (search.trim() || filter !== 'all' ? t('pos.giftCards.noneFound') : t('pos.giftCards.none')) : t('common.loading')}
            body={list.isSuccess && !search.trim() && filter === 'all' ? t('pos.giftCards.noneBody') : undefined}
          />
        )}
      </Card>
      {open ? <GiftCardModal code={open} onClose={() => setOpen(null)} /> : null}
    </>
  )
}

function useDay() {
  const { i18n } = useTranslation()
  const f = useMemo(() => new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium' }), [i18n.resolvedLanguage])
  return (iso: string) => f.format(new Date(iso))
}

function GiftCardModal({ code, onClose }: { code: string; onClose: () => void }) {
  const { t } = useTranslation()
  const errorText = useErrorText()
  const money = useMoney()
  const day = useDay()
  const q = useQuery({ queryKey: [...KEY, 'card', code], queryFn: () => api<GiftCardDetail>(`/gift-cards/${encodeURIComponent(code)}`) })
  const c = q.data
  return (
    <Modal open onClose={onClose} title={code} sub={c ? t('pos.giftCards.holds', { balance: money(c.balance), initial: money(c.initialAmount) }) : t('common.loading')} icon="gift" width={480}>
      {q.error ? <Alert tone="error">{errorText(q.error)}</Alert> : null}
      {c ? (
        <>
          <p className="muted">
            {t('pos.giftCards.sold', { date: day(c.createdAt), invoice: c.invoiceNo ?? '—' })}
            {c.client ? ` · ${t('pos.giftCards.boughtBy', { name: c.client.name })}` : ''}
          </p>
          {c.uses.length ? (
            <ul className="cl-note-list" aria-label={t('pos.giftCards.uses')}>
              {c.uses.map((u, i) => (
                <li key={i} className="cl-note" data-testid="gift-card-use">
                  <div className="cl-note-head">
                    <strong>−{money(u.amount)}</strong>
                    <small className="muted">
                      {[u.invoiceNo, day(u.at)].filter(Boolean).join(' · ')}
                      {Number(u.givenBack) > 0 ? ` · ${t('pos.giftCards.givenBack', { amount: money(u.givenBack) })}` : ''}
                    </small>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="muted">{t('pos.giftCards.unused')}</p>
          )}
        </>
      ) : null}
    </Modal>
  )
}
