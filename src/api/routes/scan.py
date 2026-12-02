"""
/scan endpoints — upload a PDF and poll scan progress.

The scan runs as a background thread (not a full task queue like Celery)
to keep deployment simple.  For production with concurrent users, replace
with a proper task queue.
"""

from __future__ import annotations

import threading
from pathlib import Path

from fastapi import APIRouter, BackgroundTasks, File, Form, HTTPException, UploadFile
from pydantic import BaseModel

from src.config import config

router = APIRouter()


class ScanStatusOut(BaseModel):
    job_id: int
    book_id: int
    status: str
    total_pages: int | None
    pages_processed: int
    pages_flagged: int
    error_message: str | None


@router.post("/upload")
async def upload_and_scan(
    background_tasks: BackgroundTasks,
    book_number: str = Form(...),
    source_url: str | None = Form(None),
    skip_ai: bool = Form(False),
    file: UploadFile = File(...),
) -> dict:
    """
    Accept a PDF upload and kick off a background scan.

    Returns immediately with the book_id and job_id so the frontend can
    start polling /scan/status/{job_id}.
    """
    config.ensure_dirs()

    # Save uploaded PDF to disk
    upload_path = config.UPLOADS_DIR / file.filename
    content = await file.read()
    upload_path.write_bytes(content)

    # Create book + job records, then hand off to background thread
    from src.database import get_session
    from src.database.models import Book, ScanJob
    from datetime import datetime, timezone

    with get_session() as session:
        book = Book(
            book_number=book_number,
            upload_filename=file.filename,
            source_url=source_url,
            status="pending",
        )
        session.add(book)
        session.flush()
        book_id = book.id

        job = ScanJob(book_id=book_id, status="queued")
        session.add(job)
        session.flush()
        job_id = job.id

    # Run scan in a background thread so the HTTP response returns immediately
    background_tasks.add_task(
        _run_scan_background,
        pdf_path=upload_path,
        book_id=book_id,
        job_id=job_id,
        book_number=book_number,
        source_url=source_url,
        skip_ai=skip_ai,
    )

    return {"book_id": book_id, "job_id": job_id, "status": "queued"}


@router.get("/status/{job_id}", response_model=ScanStatusOut)
def get_scan_status(job_id: int) -> ScanStatusOut:
    """
    Poll the progress of a running scan.

    The frontend calls this every 2 seconds to update the progress bar.
    """
    from src.database import get_session
    from src.database.models import ScanJob

    with get_session() as session:
        job = session.query(ScanJob).filter_by(id=job_id).first()
        if not job:
            raise HTTPException(status_code=404, detail="Scan job not found")
        return ScanStatusOut(
            job_id=job.id,
            book_id=job.book_id,
            status=job.status,
            total_pages=job.total_pages,
            pages_processed=job.pages_processed,
            pages_flagged=job.pages_flagged,
            error_message=job.error_message,
        )


@router.get("/export/{book_id}")
def export_book_csv(book_id: int, mode: str = "all_detections"):
    """
    Generate a CSV export for a book and stream the file to the browser.

    The frontend's Export button calls this endpoint and triggers a download.
    """
    from fastapi.responses import FileResponse
    from src.database import get_session
    from src.database.models import Book

    with get_session() as session:
        book = session.query(Book).filter_by(id=book_id).first()
        if not book:
            raise HTTPException(status_code=404, detail="Book not found")
        book_number = book.book_number

    from src.pipeline.exporter import export_csv
    output_path = export_csv(book_number=book_number, mode=mode)
    filename = f"covenants_book{book_number}_{mode}.csv"
    return FileResponse(
        path=str(output_path),
        filename=filename,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ── Background scan runner ────────────────────────────────────────────────────

def _run_scan_background(
    *,
    pdf_path: Path,
    book_id: int,
    job_id: int,
    book_number: str,
    source_url: str | None,
    skip_ai: bool,
) -> None:
    """Run the full scan pipeline in a background thread."""
    from src.database import get_session
    from src.database.models import ScanJob
    from src.pipeline.scanner import run_scan
    from datetime import datetime, timezone
    import logging

    logger = logging.getLogger(__name__)

    with get_session() as session:
        session.query(ScanJob).filter_by(id=job_id).update(
            {"status": "ocr", "started_at": datetime.now(timezone.utc)}
        )

    try:
        run_scan(
            book_number=book_number,
            pdf_path=pdf_path,
            source_url=source_url,
            skip_ai=skip_ai,
            book_id=book_id,
            job_id=job_id,
        )
    except Exception as exc:
        logger.error("Background scan failed for book %s: %s", book_number, exc)
        with get_session() as session:
            session.query(ScanJob).filter_by(id=job_id).update(
                {"status": "error", "error_message": str(exc)}
            )


# ── Upload scraped images (for the hosted site) ──────────────────────────────

def _uploaded_images_dir(book_number: str) -> Path:
    import re

    if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", book_number):
        raise HTTPException(status_code=422, detail="Invalid book number.")
    return config.DATA_DIR / "scraped_uploads" / f"book_{book_number}"


@router.get("/images/{book_number}")
def list_uploaded_pages(book_number: str) -> dict:
    """Page numbers already uploaded for this book, so an interrupted download can resume."""
    import re

    dest = _uploaded_images_dir(book_number)
    pages = []
    if dest.exists():
        for p in dest.glob("*.png"):
            m = re.search(r"(\d+)\D*$", p.stem)
            if m:
                pages.append(int(m.group(1)))
    return {"pages": sorted(pages)}


@router.post("/images/{book_number}")
async def upload_scraped_images(book_number: str, files: list[UploadFile] = File(...)) -> dict:
    """
    Receive page PNGs scraped on a researcher's Mac (deed_images/book_N/) so the
    hosted app can process them. The frontend sends them in small batches.
    """
    dest = _uploaded_images_dir(book_number)
    dest.mkdir(parents=True, exist_ok=True)

    saved = 0
    for f in files:
        name = Path(f.filename or "").name  # strip any folder path
        if not name.lower().endswith(".png"):
            continue
        (dest / name).write_bytes(await f.read())
        saved += 1

    return {"saved": saved, "total_on_server": len(list(dest.glob("*.png")))}


# ── Process pre-scraped images endpoint ──────────────────────────────────────

class ProcessRequest(BaseModel):
    book_number: str
    source_url: str | None = None
    skip_ai: bool = False
    # Optional page range. Leave both null to process every scraped page.
    # Page numbers are the real deed page numbers (from the image filenames).
    start_page: int | None = None
    end_page: int | None = None


@router.post("/process")
def process_scraped_book(req: ProcessRequest, background_tasks: BackgroundTasks) -> dict:
    """
    Run the covenant detection pipeline on images already scraped locally.

    The scraper (scrape_deeds.py) must be run on the host Mac first.
    Images are expected at deed_images/book_{number}/ which is mounted
    into the container at /app/data/scraped/book_{number}/.
    """
    import re

    from src.config import config
    from src.database import get_session
    from src.database.models import Book, ScanJob

    start_page, end_page = req.start_page, req.end_page
    if start_page is not None and start_page < 1:
        raise HTTPException(status_code=422, detail="start_page must be 1 or greater.")
    if end_page is not None and end_page < 1:
        raise HTTPException(status_code=422, detail="end_page must be 1 or greater.")
    if start_page is not None and end_page is not None and end_page < start_page:
        raise HTTPException(
            status_code=422, detail="end_page must be greater than or equal to start_page."
        )

    # Prefer images uploaded through the website (cloud); fall back to the
    # locally-mounted deed_images/ folder (Docker on the Mac).
    uploaded_dir = _uploaded_images_dir(req.book_number)
    if uploaded_dir.exists() and any(uploaded_dir.glob("*.png")):
        image_dir = uploaded_dir
    else:
        image_dir = config.DATA_DIR / "scraped" / f"book_{req.book_number}"
    if not image_dir.exists():
        raise HTTPException(
            status_code=404,
            detail=(
                f"No scraped images found for book {req.book_number}. "
                f"Run the scraper on your Mac first: "
                f"python scrape_deeds.py --book {req.book_number} --end-page 1000"
            ),
        )

    images = sorted(image_dir.glob("*.png"))
    if not images:
        raise HTTPException(status_code=404, detail=f"No PNG images found in {image_dir}")

    # Count how many images actually fall inside the requested range so the
    # user gets an immediate error instead of a background job that finds nothing.
    if start_page is not None or end_page is not None:
        _num_re = re.compile(r"(\d+)\D*$")
        in_range = 0
        for pos, img in enumerate(images, start=1):
            m = _num_re.search(img.stem)
            pn = int(m.group(1)) if m else pos
            if (start_page is None or pn >= start_page) and (
                end_page is None or pn <= end_page
            ):
                in_range += 1
        if in_range == 0:
            raise HTTPException(
                status_code=404,
                detail=(
                    f"None of the {len(images)} scraped image(s) for book "
                    f"{req.book_number} fall within pages "
                    f"{start_page or 'start'}–{end_page or 'end'}."
                ),
            )

    with get_session() as session:
        book = Book(
            book_number=req.book_number,
            upload_filename=f"scraped_book_{req.book_number}",
            source_url=req.source_url,
            status="pending",
        )
        session.add(book)
        session.flush()
        book_id = book.id

        job = ScanJob(book_id=book_id, status="queued")
        session.add(job)
        session.flush()
        job_id = job.id

    background_tasks.add_task(
        _run_process_background,
        book_id=book_id,
        job_id=job_id,
        book_number=req.book_number,
        image_dir=image_dir,
        source_url=req.source_url,
        skip_ai=req.skip_ai,
        start_page=start_page,
        end_page=end_page,
    )

    return {"book_id": book_id, "job_id": job_id, "status": "queued"}


def _run_process_background(
    *,
    book_id: int,
    job_id: int,
    book_number: str,
    image_dir: Path,
    source_url: str | None,
    skip_ai: bool,
    start_page: int | None = None,
    end_page: int | None = None,
) -> None:
    """Run the detection pipeline on pre-scraped images."""
    import logging
    from datetime import datetime, timezone
    from src.database import get_session
    from src.database.models import ScanJob
    from src.pipeline.scanner import run_scan

    logger = logging.getLogger(__name__)

    with get_session() as session:
        session.query(ScanJob).filter_by(id=job_id).update(
            {"status": "ocr", "started_at": datetime.now(timezone.utc)}
        )

    try:
        run_scan(
            book_number=book_number,
            image_dir=image_dir,
            source_url=source_url,
            skip_ai=skip_ai,
            book_id=book_id,
            job_id=job_id,
            start_page=start_page,
            end_page=end_page,
        )
    except Exception as exc:
        logger.error("Processing failed for book %s: %s", book_number, exc)
        with get_session() as session:
            session.query(ScanJob).filter_by(id=job_id).update(
                {"status": "error", "error_message": str(exc)}
            )
