export const PAGE_SIZE = 10

export const STATUSES = ['lead', 'prospect', 'customer', 'churned']
export const STATUS_LABEL = { lead: 'Lead', prospect: 'Prospect', customer: 'Customer', churned: 'Churned' }

export const SORTS = [
  { value: 'recent', label: 'Last contacted' },
  { value: 'name', label: 'Name A–Z' },
  { value: 'score', label: 'Lead score' },
  { value: 'value', label: 'Deal value' },
]
export const SORTERS = {
  recent: (a, b) => b.last - a.last,
  name: (a, b) => a.name.localeCompare(b.name),
  score: (a, b) => b.score - a.score,
  value: (a, b) => b.value - a.value,
}

export const CO_SORTS = [
  { value: 'health', label: 'Health' },
  { value: 'arr', label: 'Revenue (ARR)' },
  { value: 'people', label: 'Most contacts' },
  { value: 'name', label: 'Name A–Z' },
]

export const scoreColor = (s) => (s > 70 ? 'var(--green)' : s > 45 ? 'var(--amber)' : 'var(--red)')
export const healthColor = (h) => (h >= 75 ? 'var(--green)' : h >= 50 ? 'var(--amber)' : 'var(--red)')
export const healthLabel = (h) => (h >= 75 ? 'Healthy' : h >= 50 ? 'Needs care' : 'At risk')

/** "company:c3" → companies tab, "ct4" → open that contact */
export const parseParam = (param = '') => {
  if (param.startsWith('company:')) return { tab: 'companies', company: param.slice(8), contact: null }
  if (/^ct/.test(param)) return { tab: 'people', company: '', contact: param }
  return { tab: 'people', company: '', contact: null }
}
