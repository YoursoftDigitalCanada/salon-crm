import ClientProfile from './ClientProfile'
import ClientsPage from './ClientsPage'
import DuplicatesPage from './DuplicatesPage'
import ImportPage from './ImportPage'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** /contacts lists clients; /contacts/<client id> is that client's profile; /contacts/import and /contacts/duplicates. */
export default function Clients({ param }: { param?: string }) {
  if (param === 'import') return <ImportPage />
  if (param === 'duplicates') return <DuplicatesPage />
  return param && UUID.test(param) ? <ClientProfile key={param} id={param} /> : <ClientsPage />
}
