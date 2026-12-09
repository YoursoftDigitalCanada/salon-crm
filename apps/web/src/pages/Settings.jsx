import { useLayoutEffect, useRef } from 'react'
import Icon from '../components/Icon'
import { Card, PageHead, Segmented } from '../components/ui'
import { useApp } from '../app/store'
import { cx } from '../lib/format'
import { AppearancePanel, NotificationsPanel, ProfilePanel, TeamPanel } from './settings/Panels'
import BillingPanel from './settings/BillingPanel'
import BusinessPanel from './settings/BusinessPanel'
import BranchesPanel from './settings/BranchesPanel'
import BookingPanel from './settings/BookingPanel'
import TaxPanel from './settings/TaxPanel'
import ReceiptsPanel from './settings/ReceiptsPanel'
import LoyaltyPanel from './settings/LoyaltyPanel'
import PaymentsPanel from './settings/PaymentsPanel'
import ChannelsPanel from './settings/ChannelsPanel'
import MessagingRulesPanel from './settings/MessagingRulesPanel'
import AiReceptionistPanel from './settings/AiReceptionistPanel'
import OnlineBookingPanel from './settings/OnlineBookingPanel'
import ConsentPanel from './settings/ConsentPanel'
import ServicesPanel from './settings/ServicesPanel'
import StaffPanel from './settings/StaffPanel'
import DataPanel from './settings/DataPanel'
import '../styles/pages/settings.css'

const TABS = [
  { id: 'profile', label: 'Profile', icon: 'user', hint: 'Name, avatar and contact', panel: ProfilePanel },
  { id: 'appearance', label: 'Appearance', icon: 'palette', hint: 'Theme, colour and motion', panel: AppearancePanel },
  { id: 'business', label: 'Business', icon: 'building', hint: 'Details, logo and brand colour', panel: BusinessPanel },
  { id: 'branches', label: 'Branches & hours', icon: 'pin', hint: 'Locations, opening hours and closures', panel: BranchesPanel },
  { id: 'services', label: 'Services', icon: 'tag', hint: 'Menu, categories and resources', panel: ServicesPanel },
  { id: 'staff', label: 'Staff', icon: 'users', hint: 'People, shifts, services and time off', panel: StaffPanel },
  { id: 'booking', label: 'Booking policy', icon: 'calendar', hint: 'Slots, notice, cancellations and deposits', panel: BookingPanel },
  { id: 'online', label: 'Online booking', icon: 'globe', hint: 'Booking link, QR code and website widget', panel: OnlineBookingPanel },
  { id: 'tax', label: 'Tax', icon: 'percent', hint: 'GST, VAT and other rates', panel: TaxPanel },
  { id: 'receipts', label: 'Receipts', icon: 'file', hint: 'Tax numbers, invoice numbers, header and footer', panel: ReceiptsPanel },
  { id: 'loyalty', label: 'Loyalty', icon: 'star', hint: 'Points clients earn and spend at the till', panel: LoyaltyPanel },
  { id: 'payments', label: 'Payments', icon: 'dollar', hint: 'Stripe or Razorpay for online deposits', panel: PaymentsPanel },
  { id: 'channels', label: 'Channels', icon: 'chat', hint: 'Your Telegram and Viber bots, and Twilio for texts', panel: ChannelsPanel },
  // Phase 18F: the main switch for automated client messages, SMS hours and limits, the channels by day.
  { id: 'messaging', label: 'Messaging rules', icon: 'bell', hint: 'Automated messages, SMS hours and limits, channels by day', panel: MessagingRulesPanel },
  { id: 'ai', label: 'AI receptionist', icon: 'phone', hint: 'Talk to your receptionist from this browser', panel: AiReceptionistPanel },
  { id: 'consent', label: 'Consent forms', icon: 'file', hint: 'What clients sign before a treatment', panel: ConsentPanel },
  { id: 'notifications', label: 'Notifications', icon: 'bell', hint: 'Email, push and in-app', panel: NotificationsPanel },
  { id: 'team', label: 'Team', icon: 'users', hint: 'Members, roles and seats', panel: TeamPanel },
  { id: 'billing', label: 'Billing', icon: 'receipt', hint: 'Plan, usage and invoices', panel: BillingPanel },
  // Phase 17: the owner's full export and salon deletion.
  { id: 'data', label: 'Your data', icon: 'download', hint: 'Export everything or delete the salon', panel: DataPanel },
]

/** #/settings/<tab> — every tab is linkable; switching updates the URL. */
export default function Settings({ param }) {
  const { go, premium } = useApp()
  const current = TABS.find((t) => t.id === param) ?? TABS[0]
  const Panel = current.panel
  const list = useRef(null)
  const ind = useRef(null)

  /* the highlight slides to the active tab; written to the DOM so it never re-renders */
  useLayoutEffect(() => {
    const place = () => {
      const btn = list.current?.querySelector(`[data-tab="${current.id}"]`)
      if (!btn || !ind.current) return
      ind.current.style.opacity = '1'
      ind.current.style.height = `${btn.offsetHeight}px`
      ind.current.style.transform = `translateY(${btn.offsetTop}px)`
    }
    place()
    const ro = new ResizeObserver(place)
    ro.observe(list.current)
    return () => ro.disconnect()
  }, [current.id])

  const pick = (id) => {
    if (id !== current.id) go('settings', id)
  }

  return (
    <div className="st-page">
      <PageHead eyebrow="Workspace" title="Settings" sub="Manage your profile, how Salon CRM looks, who’s on your team and what you pay." />

      <div className="st-mobile-tabs rv" style={{ '--i': 0 }}>
        <Segmented items={TABS.map((t) => ({ value: t.id, label: t.label, icon: t.icon }))} value={current.id} onChange={pick} size="sm" label="Settings section" />
      </div>

      <div className="st-layout">
        <Card as="nav" className="st-nav" d={60} aria-label="Settings sections">
          <div className="st-tabs" ref={list}>
            <span className="st-ind" ref={ind} />
            {TABS.map((t, i) => (
              <button key={t.id} type="button" data-tab={t.id} className={cx('st-tab rv', current.id === t.id && 'on')} style={{ '--i': i }} onClick={() => pick(t.id)} aria-current={current.id === t.id ? 'page' : undefined}>
                <span className="st-tab-ic">
                  <Icon name={t.icon} size={18} />
                </span>
                <span className="st-tab-txt">
                  <strong>{t.label}</strong>
                  <small>{t.hint}</small>
                </span>
                {t.id === 'billing' && !premium ? <em className="st-tab-badge">Free</em> : null}
              </button>
            ))}
          </div>
          <div className="st-help rv" style={{ '--i': 6 }}>
            <Icon name="help" size={18} />
            <span>
              <strong>Need a hand?</strong>
              <small>Press ? for keyboard shortcuts</small>
            </span>
          </div>
        </Card>

        <div key={current.id} className="st-panel">
          <Panel />
        </div>
      </div>
    </div>
  )
}
