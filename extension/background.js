/**
 * Covenant Detector Helper — background service worker.
 *
 * The website connects with chrome.runtime.connect(EXTENSION_ID) and sends
 *   { type: 'start', book, start, end, skip: [pageNumbers already on server] }
 * We open the Broome County records site in a normal tab (the researcher's own
 * Chrome session), step through the book page by page, and post each page image
 * back over the port as { type: 'page', page, dataUrl }. The website uploads it.
 *
 * Mirrors the navigation in scrape_deeds.py (same selectors, same polite delays).
 */

const LANDING_URL = 'https://www.searchiqs.com/nybro/'
const SEL = {
  guestLogin: '#btnGuestLogin',
  indexLink: 'a[href*="InfodexMain"]',
  gotoTab: '#ContentPlaceHolder1_liGoToDoc a',
  bookInput: '#ContentPlaceHolder1_txtGoToBook',
  pageInput: '#ContentPlaceHolder1_txtGoToPage',
  goButton: '#ContentPlaceHolder1_btnGoToDocument',
  pageImage: 'img.atala_page_image',
}
const MIN_DELAY = 3000
const MAX_DELAY = 6000
const MAX_RETRIES = 3

const sleep = ms => new Promise(r => setTimeout(r, ms))
const jitter = (a, b) => sleep(a + Math.random() * (b - a))

// Run a function inside the county tab. Returns undefined while the tab is mid-navigation.
async function run(tabId, func, args = []) {
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func, args })
    return res?.result
  } catch (_) {
    return undefined
  }
}

async function waitFor(tabId, check, args, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await run(tabId, check, args)
    if (v) return v
    await sleep(1000)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const exists = sel => !!document.querySelector(sel)
const click = sel => {
  const el = document.querySelector(sel)
  if (el) el.click()
  return !!el
}

/** Landing page → guest login → index books → "Go To Document" form. */
async function initSession(tabId, status) {
  status('Opening the county records site… (if it shows a checkbox, click it)')
  await chrome.tabs.update(tabId, { url: LANDING_URL })
  await jitter(2000, 3000)

  // Up to 3 minutes: the researcher may need to click a "verify you are human" box.
  const where = await waitFor(
    tabId,
    (a, b) => (document.querySelector(a) ? 'login' : document.querySelector(b) ? 'form' : null),
    [SEL.guestLogin, SEL.bookInput],
    180000,
    'the county site to load',
  )

  if (where === 'login') {
    status('Signing in as guest…')
    await run(tabId, click, [SEL.guestLogin])
    await jitter(2000, 4000)
    await waitFor(
      tabId,
      (a, b) => !!(document.querySelector(a) || document.querySelector(b)),
      [SEL.indexLink, SEL.bookInput],
      60000,
      'the deed index',
    )
  }

  if (!(await run(tabId, exists, [SEL.bookInput]))) {
    await run(tabId, click, [SEL.indexLink])
    await jitter(2000, 3000)
  }
  await run(tabId, click, [SEL.gotoTab])
  await jitter(500, 1500)
  await waitFor(tabId, exists, [SEL.bookInput], 30000, 'the Go To Document form')
}

/** Navigate to one page and return the full-resolution image as a data URL. */
async function capturePage(tabId, book, page) {
  const oldSrc = (await run(tabId, s => document.querySelector(s)?.src || '', [SEL.pageImage])) || ''

  await run(
    tabId,
    (sel, book, page) => {
      document.querySelector(sel.bookInput).value = String(book)
      document.querySelector(sel.pageInput).value = String(page)
      document.querySelector(sel.goButton)?.click()
    },
    [SEL, book, page],
  )

  const src = await waitFor(
    tabId,
    (s, old) => {
      const img = document.querySelector(s)
      return img && img.src && img.src !== old && img.naturalWidth > 0 ? img.src : null
    },
    [SEL.pageImage, oldSrc],
    30000,
    `page ${page} to load`,
  )
  await jitter(1000, 2000)

  // Same-origin fetch inside the county tab carries its session cookies.
  const fullRes = src.replace(/atala_doczoom=[0-9.]+/, 'atala_doczoom=1.0')
  const dataUrl = await run(
    tabId,
    async url => {
      const r = await fetch(url, { credentials: 'include' })
      const blob = await r.blob()
      if (blob.size < 10000) return null // real pages are >10 KB
      return await new Promise(res => {
        const fr = new FileReader()
        fr.onloadend = () => res(fr.result)
        fr.readAsDataURL(blob)
      })
    },
    [fullRes],
  )
  if (!dataUrl) throw new Error(`page ${page} image was empty`)
  return dataUrl
}

async function scrape(port, { book, start, end, skip = [] }) {
  const send = msg => {
    try {
      port.postMessage(msg)
    } catch (_) {}
  }
  const status = text => send({ type: 'status', text })
  let cancelled = false
  port.onDisconnect.addListener(() => (cancelled = true))

  const skipSet = new Set(skip)
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true })
  const tabId = tab.id

  try {
    await initSession(tabId, status)
    status('Downloading pages…')

    for (let page = start; page <= end && !cancelled; page++) {
      if (skipSet.has(page)) {
        send({ type: 'skipped', page })
        continue
      }
      let ok = false
      for (let attempt = 1; attempt <= MAX_RETRIES && !ok && !cancelled; attempt++) {
        try {
          const dataUrl = await capturePage(tabId, book, page)
          send({ type: 'page', page, dataUrl })
          ok = true
        } catch (e) {
          if (attempt < MAX_RETRIES) {
            status(`Page ${page}: retrying (${e.message})`)
            await sleep(5000)
            try {
              await initSession(tabId, status)
            } catch (_) {}
          } else {
            send({ type: 'failed', page, error: e.message })
          }
        }
      }
      await jitter(MIN_DELAY, MAX_DELAY)
    }
    send({ type: 'done', cancelled })
  } catch (e) {
    send({ type: 'error', error: e.message })
  } finally {
    chrome.tabs.remove(tabId).catch(() => {})
  }
}

let busy = false

chrome.runtime.onMessageExternal.addListener((msg, _sender, reply) => {
  if (msg?.type === 'ping') reply({ ok: true, version: chrome.runtime.getManifest().version, busy })
})

chrome.runtime.onConnectExternal.addListener(port => {
  port.onMessage.addListener(async msg => {
    if (msg?.type !== 'start') return
    if (busy) {
      port.postMessage({ type: 'error', error: 'A download is already running in this browser.' })
      return
    }
    busy = true
    try {
      await scrape(port, msg)
    } finally {
      busy = false
    }
  })
})
