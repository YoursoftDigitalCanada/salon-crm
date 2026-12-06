/* Export helpers: CSV for spreadsheets, JSON for developers. Everything runs in the browser. */

const cell = (v) => {
  if (v == null) return ''
  const s = String(v)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** columns: [{ label, get: (row) => value }] */
export const toCsv = (rows, columns) =>
  [columns.map((c) => cell(c.label)).join(','), ...rows.map((r) => columns.map((c) => cell(c.get(r))).join(','))].join('\n')

/** Hand the browser a file to save. */
export const saveFile = (name, text, type = 'text/plain') => {
  /* BOM so Excel opens UTF-8 CSV files with the right characters */
  const body = type === 'text/csv' ? `${String.fromCharCode(0xfeff)}${text}` : text
  const url = URL.createObjectURL(new Blob([body], { type: `${type};charset=utf-8` }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 800)
}

export const downloadCsv = (name, rows, columns) => saveFile(`${name}.csv`, toCsv(rows, columns), 'text/csv')

export const downloadJson = (name, data) => saveFile(`${name}.json`, JSON.stringify(data, null, 2), 'application/json')

/** Copy text; falls back silently where the clipboard API is blocked. */
export const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
