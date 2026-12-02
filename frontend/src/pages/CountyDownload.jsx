import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  listUploadedPages,
  processScrapedBook,
  uploadPageImage,
  uploadScrapedImages,
} from '../api'

// Fixed ID from the "key" in extension/manifest.json
const EXTENSION_ID = 'cmmjgnimioobhohmbcdedohhnjpmddli'

function pingExtension() {
  return new Promise(resolve => {
    const rt = window.chrome?.runtime
    if (!rt?.sendMessage) return resolve(null)
    try {
      rt.sendMessage(EXTENSION_ID, { type: 'ping' }, res => {
        if (rt.lastError || !res?.ok) resolve(null)
        else resolve(res)
      })
    } catch (_) {
      resolve(null)
    }
  })
}

export default function CountyDownload() {
  const navigate = useNavigate()
  const [ext, setExt] = useState(undefined) // undefined = checking, null = missing
  const [bookNumber, setBookNumber] = useState('')
  const [startPage, setStartPage] = useState('1')
  const [endPage, setEndPage] = useState('')
  const [running, setRunning] = useState(false)
  const [status, setStatus] = useState('')
  const [done, setDone] = useState(0)
  const [failed, setFailed] = useState([])
  const [error, setError] = useState(null)
  const portRef = useRef(null)

  useEffect(() => {
    pingExtension().then(setExt)
    // Re-check when the researcher comes back after installing the helper
    const onFocus = () => pingExtension().then(setExt)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])

  // Warn before closing the tab mid-download
  useEffect(() => {
    if (!running) return
    const warn = e => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [running])

  async function start(e) {
    e.preventDefault()
    setError(null)
    const book = bookNumber.trim()
    const s = Number(startPage)
    const en = Number(endPage)
    if (!book) return setError('Please enter a book number.')
    if (!Number.isInteger(s) || s < 1) return setError('First page must be 1 or greater.')
    if (!Number.isInteger(en) || en < s) return setError('Last page must be a number ≥ the first page.')

    let skip = []
    try {
      skip = await listUploadedPages(book)
    } catch (err) {
      return setError(err.message)
    }
    const total = en - s + 1
    const alreadyHave = skip.filter(p => p >= s && p <= en).length

    setRunning(true)
    setDone(alreadyHave)
    setFailed([])
    setStatus('Starting…')

    const port = window.chrome.runtime.connect(EXTENSION_ID)
    portRef.current = port
    let uploads = Promise.resolve()
    let finished = false

    const finish = async (cancelled, failedPages) => {
      finished = true
      await uploads
      port.disconnect()
      if (cancelled) {
        setRunning(false)
        setStatus('Stopped. Click Start again to resume where it left off.')
        return
      }
      setStatus('All pages downloaded — starting the scan…')
      try {
        const { job_id } = await processScrapedBook(book, null, false, { startPage: s, endPage: en })
        navigate(`/processing/${job_id}`)
      } catch (err) {
        setError(err.message)
        setRunning(false)
      }
    }

    const failedPages = []
    port.onMessage.addListener(msg => {
      if (msg.type === 'status') setStatus(msg.text)
      else if (msg.type === 'skipped') {
        /* already on server */
      } else if (msg.type === 'page') {
        // Upload in order; keep the chain going even if one upload fails
        uploads = uploads.then(() =>
          uploadPageImage(book, msg.page, msg.dataUrl)
            .then(() => setDone(d => d + 1))
            .catch(() => {
              failedPages.push(msg.page)
              setFailed([...failedPages])
            }),
        )
        setStatus(`Downloading page ${msg.page} of ${en}…`)
      } else if (msg.type === 'failed') {
        failedPages.push(msg.page)
        setFailed([...failedPages])
      } else if (msg.type === 'done') {
        finish(msg.cancelled, failedPages)
      } else if (msg.type === 'error') {
        finished = true
        setError(msg.error)
        setRunning(false)
        port.disconnect()
      }
    })
    port.onDisconnect.addListener(() => {
      if (!finished) {
        setError('Lost contact with the helper extension. Click Start to resume.')
        setRunning(false)
      }
    })
    port.postMessage({ type: 'start', book, start: s, end: en, skip })
    setStatus(`Opening the county site… ${total} pages to fetch`)
  }

  function stop() {
    portRef.current?.disconnect()
    setRunning(false)
    setStatus('Stopped. Click Start again to resume where it left off.')
  }

  const total = Number(endPage) - Number(startPage) + 1
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0

  if (ext === undefined) {
    return (
      <div className="card">
        <span className="spinner spinner-sm" /> Checking for the download helper…
      </div>
    )
  }

  if (ext === null) {
    return (
      <>
        <div className="card">
          <h2 style={{ fontSize: 18, marginBottom: 8 }}>One-time setup: install the download helper</h2>
          <p className="small" style={{ marginBottom: 16 }}>
            The county site only allows downloads from a real person's browser, so a small
            Chrome helper does the downloading for you. You only do this once per computer.
          </p>
          <ol style={{ paddingLeft: 20, lineHeight: 1.7, fontSize: 14 }}>
            <li style={{ marginBottom: 12 }}>
              <a className="btn btn-primary btn-sm" href="/download/extension">
                ⬇ Download the helper
              </a>
              <div className="hint">
                Open your <b>Downloads</b> folder and double-click <code>covenant-helper.zip</code>.
                This creates a folder named <code>covenant-helper</code>.
              </div>
            </li>
            <li style={{ marginBottom: 12 }}>
              Open a new Chrome tab and paste this into the address bar, then press Enter:
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 4 }}>
                <code style={{ background: '#f3f4f6', padding: '4px 8px', borderRadius: 4 }}>
                  chrome://extensions
                </code>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => navigator.clipboard?.writeText('chrome://extensions')}
                >
                  Copy
                </button>
              </div>
              <div className="hint">(Chrome doesn't allow clicking a link to this page, so it must be pasted.)</div>
            </li>
            <li style={{ marginBottom: 12 }}>
              Turn on <b>Developer mode</b> using the switch in the <b>top-right</b> corner.
            </li>
            <li style={{ marginBottom: 12 }}>
              Click <b>Load unpacked</b> (top-left), go to <b>Downloads</b>, click the{' '}
              <code>covenant-helper</code> <b>folder once</b> to highlight it, then click{' '}
              <b>Select</b>.
              <div className="hint">
                Select the folder itself, not a file inside it.
              </div>
            </li>
            <li style={{ marginBottom: 12 }}>
              Check that <b>Covenant Detector Helper</b> now appears in the list with its switch on.
            </li>
            <li>
              Come back to this tab and click:{' '}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => window.location.reload()}
              >
                ✓ I've installed it
              </button>
              <div className="hint">
                The Book Number form will appear. If these steps still show, the helper isn't
                loaded. Check for a red <b>Errors</b> button on it in <code>chrome://extensions</code>.
              </div>
            </li>
          </ol>
          <p className="hint">
            Requires Google Chrome (Edge and Brave also work). You only do this once per computer.
          </p>
        </div>
        <FolderFallback />
      </>
    )
  }

  return (
    <>
      <div className="card">
        {error && (
          <div className="alert alert-error mb-16">
            <span>⚠️</span> {error}
          </div>
        )}
        <form onSubmit={start}>
          <div className="form-group">
            <label htmlFor="cd-book">Book Number *</label>
            <input
              id="cd-book"
              type="text"
              placeholder="e.g. 290"
              value={bookNumber}
              onChange={e => setBookNumber(e.target.value)}
              disabled={running}
            />
          </div>
          <div className="form-group">
            <label>Pages *</label>
            <div style={{ display: 'flex', gap: 12 }}>
              <input
                type="number"
                min="1"
                placeholder="First page"
                value={startPage}
                onChange={e => setStartPage(e.target.value)}
                disabled={running}
                aria-label="First page"
              />
              <input
                type="number"
                min="1"
                placeholder="Last page (e.g. 600)"
                value={endPage}
                onChange={e => setEndPage(e.target.value)}
                disabled={running}
                aria-label="Last page"
              />
            </div>
            <p className="hint">Try a few pages first (e.g. 1–5) to make sure it works.</p>
          </div>

          {running ? (
            <>
              <div style={{ background: '#e5e7eb', borderRadius: 6, height: 10, marginBottom: 8 }}>
                <div
                  style={{ width: `${pct}%`, background: '#2563eb', height: 10, borderRadius: 6 }}
                />
              </div>
              <p className="small" style={{ marginBottom: 12 }}>
                {done} / {total} pages · {status}
              </p>
              <button type="button" className="btn btn-ghost btn-full" onClick={stop}>
                Stop
              </button>
            </>
          ) : (
            <>
              {status && <p className="small" style={{ marginBottom: 12 }}>{status}</p>}
              <button type="submit" className="btn btn-primary btn-lg btn-full">
                ▶ Download &amp; Scan
              </button>
            </>
          )}
          {failed.length > 0 && (
            <p className="hint" style={{ color: '#b91c1c', marginTop: 8 }}>
              Couldn't get page(s) {failed.join(', ')}. Click Start again afterwards to retry them.
            </p>
          )}
        </form>
      </div>

      <div className="card card-sm mt-24" style={{ background: '#eff6ff', borderColor: '#bfdbfe' }}>
        <p className="small bold mb-4">💡 How this works</p>
        <ul style={{ paddingLeft: 18, fontSize: 13, color: '#1e40af', lineHeight: 1.8 }}>
          <li>A county-site tab opens. If it shows a “verify you are human” box, click it.</li>
          <li>Keep this tab and the county tab open. Your computer must stay awake.</li>
          <li>A full book takes 1–2 hours (3–6 seconds per page). The scan starts automatically after.</li>
          <li>If it stops, click Start again — pages already downloaded are skipped.</li>
        </ul>
      </div>

      <FolderFallback />
    </>
  )
}

/** Fallback: upload a deed_images/book_N folder made by scrape_deeds.py. */
function FolderFallback() {
  const navigate = useNavigate()
  const inputRef = useRef(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  async function onPick(e) {
    const pngs = Array.from(e.target.files || []).filter(f => f.name.toLowerCase().endsWith('.png'))
    const m = (pngs[0]?.webkitRelativePath || '').match(/book_([A-Za-z0-9_-]+)\//)
    if (!pngs.length || !m) {
      setMsg('Choose a folder named like book_290 containing page images.')
      return
    }
    const book = m[1]
    setBusy(true)
    try {
      await uploadScrapedImages(book, pngs, (d, t) => setMsg(`Uploading ${d} / ${t}…`))
      const { job_id } = await processScrapedBook(book, null, false)
      navigate(`/processing/${job_id}`)
    } catch (err) {
      setMsg(err.message)
      setBusy(false)
    }
  }

  return (
    <details className="mt-24 small">
      <summary style={{ cursor: 'pointer', color: '#6b7280' }}>
        Advanced: upload a folder made by the scraper script
      </summary>
      <div style={{ marginTop: 8 }}>
        <input
          ref={inputRef}
          type="file"
          webkitdirectory=""
          directory=""
          multiple
          onChange={onPick}
          disabled={busy}
        />
        {msg && <p className="hint">{msg}</p>}
      </div>
    </details>
  )
}
