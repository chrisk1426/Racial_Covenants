/**
 * API client — thin wrappers around fetch() for each backend endpoint.
 * All routes are relative so the Vite proxy (dev) or same-origin (prod) handles them.
 */

async function request(url, options = {}) {
  const res = await fetch(url, options)
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = await res.json()
      detail = body.detail || JSON.stringify(body)
    } catch (_) {}
    throw new Error(detail)
  }
  return res.json()
}

// ── Scan ──────────────────────────────────────────────────────────────────────

export async function uploadScan(bookNumber, sourceUrl, file, skipAi = false) {
  const form = new FormData()
  form.append('book_number', bookNumber)
  if (sourceUrl) form.append('source_url', sourceUrl)
  form.append('skip_ai', String(skipAi))
  form.append('file', file)
  return request('/scan/upload', { method: 'POST', body: form })
}

export async function getScanStatus(jobId) {
  return request(`/scan/status/${jobId}`)
}

/** Page numbers already uploaded for a book (lets an interrupted download resume). */
export async function listUploadedPages(bookNumber) {
  const { pages } = await request(`/scan/images/${encodeURIComponent(bookNumber)}`)
  return pages
}

/** Upload one page image (a data: URL from the helper extension). */
export async function uploadPageImage(bookNumber, page, dataUrl) {
  const blob = await (await fetch(dataUrl)).blob()
  const form = new FormData()
  form.append('files', blob, `page_${String(page).padStart(4, '0')}.png`)
  return request(`/scan/images/${encodeURIComponent(bookNumber)}`, { method: 'POST', body: form })
}

/** Upload scraped page PNGs in batches. onProgress(doneCount, total). */
export async function uploadScrapedImages(bookNumber, files, onProgress = () => {}) {
  const BATCH = 20
  for (let i = 0; i < files.length; i += BATCH) {
    const form = new FormData()
    files.slice(i, i + BATCH).forEach(f => form.append('files', f, f.name))
    await request(`/scan/images/${encodeURIComponent(bookNumber)}`, { method: 'POST', body: form })
    onProgress(Math.min(i + BATCH, files.length), files.length)
  }
}

export async function processScrapedBook(
  bookNumber,
  sourceUrl,
  skipAi = false,
  { startPage = null, endPage = null } = {},
) {
  return request('/scan/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      book_number: bookNumber,
      source_url: sourceUrl || null,
      skip_ai: skipAi,
      start_page: startPage,
      end_page: endPage,
    }),
  })
}

export function exportCsvUrl(bookId, mode = 'all_detections') {
  return `/scan/export/${bookId}?mode=${mode}`
}

// ── Books ─────────────────────────────────────────────────────────────────────

export async function listBooks() {
  return request('/books/')
}

export async function getBook(bookId) {
  return request(`/books/${bookId}`)
}

export async function getBookResults(bookId) {
  return request(`/books/${bookId}/results`)
}

export async function getBookPages(bookId) {
  return request(`/books/${bookId}/pages`)
}

export function pageImageUrl(path) {
  return `/page-image?path=${encodeURIComponent(path)}`
}

export async function getPageDetail(bookId, pageNumber) {
  return request(`/books/${bookId}/pages/${pageNumber}`)
}

// ── Detections / Reviews ──────────────────────────────────────────────────────

export async function submitReview(detectionId, { decision, notes, grantor_grantee, property_info }) {
  return request(`/detections/${detectionId}/review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision, notes, grantor_grantee, property_info }),
  })
}

// ── Dashboard ─────────────────────────────────────────────────────────────────

export async function getStats() {
  return request('/stats')
}
