import { useEffect, useRef, useState } from 'react'
import { getBookPages, pageImageUrl } from '../api'

function PageImage({ page, lazy = false }) {
  const [failed, setFailed] = useState(false)
  if (!page.image_path || failed) {
    return <span className="page-gallery-unavailable">Image unavailable</span>
  }
  return (
    <img
      src={pageImageUrl(page.image_path)}
      alt={lazy ? '' : `Scanned deed page ${page.page_number}`}
      loading={lazy ? 'lazy' : 'eager'}
      onError={() => setFailed(true)}
    />
  )
}

export default function PageGallery({ bookId }) {
  const [pages, setPages] = useState(null)
  const [error, setError] = useState(null)
  const [index, setIndex] = useState(null)
  const dialog = useRef(null)

  useEffect(() => {
    let active = true
    getBookPages(bookId)
      .then(result => { if (active) setPages(result) })
      .catch(err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [bookId])

  if (error) return <p className="alert alert-error" role="alert">{error}</p>
  if (!pages) return <p role="status">Loading page images…</p>
  if (!pages.length) return <p>No scanned pages are available for this scan yet.</p>

  const page = pages[index]

  return (
    <section aria-label="Scanned page images">
      <p className="page-sub mb-24">{pages.length} scanned {pages.length === 1 ? 'page' : 'pages'}</p>
      <div className="page-gallery">
        {pages.map((item, position) => (
          <button
            className="page-gallery-card"
            key={item.page_number}
            onClick={() => {
              setIndex(position)
              dialog.current.showModal()
              dialog.current.scrollTop = 0
            }}
          >
            <div className="page-gallery-thumbnail"><PageImage page={item} lazy /></div>
            <span>Page {item.page_number}</span>
          </button>
        ))}
      </div>
      <dialog className="page-gallery-dialog" ref={dialog} aria-labelledby="page-gallery-title"
        onClose={() => setIndex(null)}>
        {page && <>
        <div className="page-gallery-toolbar">
          <h2 id="page-gallery-title" aria-live="polite">Page {page.page_number}</h2>
          <button className="btn btn-ghost btn-sm" onClick={() => dialog.current.close()}>Close</button>
          <button className="btn btn-ghost btn-sm" disabled={index === 0} onClick={() => {
            setIndex(index - 1)
            dialog.current.scrollTop = 0
          }}>Previous</button>
          <button className="btn btn-ghost btn-sm" disabled={index === pages.length - 1} onClick={() => {
            setIndex(index + 1)
            dialog.current.scrollTop = 0
          }}>Next</button>
          {page.image_path && (
            <a className="btn btn-ghost btn-sm" href={pageImageUrl(page.image_path)}
              target="_blank" rel="noreferrer">Full-size image</a>
          )}
        </div>
        <PageImage key={page.page_number} page={page} />
        </>}
      </dialog>
    </section>
  )
}
