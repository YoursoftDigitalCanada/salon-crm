import { useApp } from '../app/store'
import { AssignmentModal, BoardModal, ComposeModal, ContactModal, DealModal, EventModal, InviteModal, TaskModal } from './Forms'
import { LogoutModal, RescheduleModal, ShortcutsModal, UpgradeModal } from './Misc'
import { ContactDrawer, DealDrawer } from './Drawers'

/* One place that renders whichever dialog is open: openModal('deal', { stage: 'proposal' }) */
const MODALS = {
  deal: DealModal,
  contact: ContactModal,
  task: TaskModal,
  event: EventModal,
  board: BoardModal,
  assignment: AssignmentModal,
  compose: ComposeModal,
  invite: InviteModal,
  upgrade: UpgradeModal,
  reschedule: RescheduleModal,
  logout: LogoutModal,
  shortcuts: ShortcutsModal,
  dealDrawer: DealDrawer,
  contactDrawer: ContactDrawer,
}

export default function ModalHost() {
  const { modal, closeModal } = useApp()
  const M = MODALS[modal.type]
  if (!M) return null
  return <M key={modal.id} open={modal.open} onClose={closeModal} {...modal.props} />
}
