import ClientProfile from './ClientProfile'
import ClientsPage from './ClientsPage'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** /contacts lists clients; /contacts/<client id> is that client's profile. */
export default function Clients({ param }: { param?: string }) {
  return param && UUID.test(param) ? <ClientProfile key={param} id={param} /> : <ClientsPage />
}
