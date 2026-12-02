"""
Stage 3: AI Classification — determine whether a candidate page contains
racial covenant language.

After the keyword pre-filter (Stage 2) identifies candidate pages, this
module sends each one to Claude for nuanced understanding.  Claude can:
    - Recognize variant phrasing not in the keyword list
    - Understand context (a page about a "race" car club ≠ a covenant)
    - Handle euphemistic or indirect restriction language

Two input modes:
    - Text mode:   OCR text is sent as a text prompt (cheaper, faster)
    - Vision mode: The page image is sent alongside (or instead of) text
                   when OCR confidence is low (see ocr.py)

Prompt design:
    - Instructs Claude to err on the side of flagging (recall > precision)
    - Returns structured JSON for easy parsing
    - Stores the full raw response for debugging and prompt refinement

Rate limiting:
    - API_RATE_LIMIT_DELAY (default 0.5s) is inserted between calls
    - Retry logic handles transient API errors
"""

from __future__ import annotations

import base64
import json
import logging
import re
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from src.config import config

logger = logging.getLogger(__name__)

# ── Prompt ────────────────────────────────────────────────────────────────────

CLASSIFICATION_PROMPT = """\
You are analyzing a scanned property deed page from Broome County, NY,
dated approximately 1920s–1960s.

Your task: Determine whether this page contains racial covenant language —
any clause that restricts the sale, lease, transfer, or occupancy of
property based on race, ethnicity, or national origin.

Known examples of such language (not exhaustive):
- "not to sell or lease to Italians or colored people"
- "shall not be sold or leased to, or permitted to be occupied by Italians or colored people"
- "said lot shall never be occupied by a colored person"
- "shall not be sold, assigned or transferred to any person not of the white or Caucasian race"

Groups that were historically targeted include (but are not limited to):
African Americans, Italian Americans, Hispanic/Latino individuals, Jewish people,
Asian Americans, and other non-white or non-Caucasian populations.

ALSO FLAG covenants BY REFERENCE. Many deeds carry a racial restriction without
repeating it, e.g. "subject to the same conditions and restrictions as contained
in the deed to ... recorded in Book 221 of Deeds at page 83". Flag these as
contains_covenant=true with confidence "low" (or "medium" if the land comes from a
developer known for racial covenants, such as the Endicott Land Company), quote the
reference in relevant_text, use target_groups ["unknown - see referenced deed"],
and put the referenced book and page in notes when legible. An earlier deed
cited only to establish ownership history does not qualify. The current deed
must carry forward the cited restrictions. Preserve a review flag when their
racial character can only be determined by checking the cited deed.

IMPORTANT: If you are uncertain, err on the side of flagging the page.
Missing a genuine covenant is far worse than a false positive — a human
researcher will review every flagged page.

Respond ONLY with a JSON object in this exact format (no markdown, no commentary):
{
  "contains_covenant": true or false,
  "confidence": "high" or "medium" or "low",
  "relevant_text": "exact quote of the restrictive language if found, or null",
  "target_groups": ["list", "of", "groups", "targeted"],
  "notes": "any additional context or caveats"
}

PAGE TEXT:
---
{ocr_text}
---"""

# Prompt used when sending the page image directly (vision mode)
VISION_PROMPT = """\
You are analyzing a scanned property deed page from Broome County, NY,
dated approximately 1920s–1960s.

Your task: Read the text on this page and determine whether it contains
racial covenant language — any clause that restricts the sale, lease,
transfer, or occupancy of property based on race, ethnicity, or national origin.

Known examples of such language (not exhaustive):
- "not to sell or lease to Italians or colored people"
- "shall not be sold or leased to, or permitted to be occupied by..."
- "said lot shall never be occupied by a colored person"
- "shall not be sold, assigned or transferred to any person not of the white or Caucasian race"

ALSO FLAG covenants BY REFERENCE. Many deeds carry a racial restriction without
repeating it, e.g. "subject to the same conditions and restrictions as contained
in the deed to ... recorded in Book 221 of Deeds at page 83". Flag these as
contains_covenant=true with confidence "low" (or "medium" if the land comes from a
developer known for racial covenants, such as the Endicott Land Company), quote the
reference in relevant_text, use target_groups ["unknown - see referenced deed"],
and put the referenced book and page in notes when legible. An earlier deed
cited only to establish ownership history does not qualify. The current deed
must carry forward the cited restrictions. Preserve a review flag when their
racial character can only be determined by checking the cited deed.

The page may be handwritten; read it carefully.

IMPORTANT: If you are uncertain, err on the side of flagging the page.

Respond ONLY with a JSON object in this exact format (no markdown, no commentary):
{
  "contains_covenant": true or false,
  "confidence": "high" or "medium" or "low",
  "relevant_text": "exact quote of the restrictive language if found, or null",
  "target_groups": ["list", "of", "groups", "targeted"],
  "notes": "any additional context or caveats"
}"""


# ── Result type ───────────────────────────────────────────────────────────────

@dataclass
class ClassificationResult:
    contains_covenant: bool
    confidence: str            # "high" | "medium" | "low"
    relevant_text: str | None
    target_groups: list[str]
    notes: str
    ai_model: str | None
    raw_response: dict         # full Claude response stored for debugging
    detection_method: str      # "ai_text" | "ai_vision" | "keyword_only"


# ── Main classification functions ─────────────────────────────────────────────

def classify_page_text(ocr_text: str) -> ClassificationResult:
    """
    Classify a page using its OCR-extracted text.

    Called when Tesseract confidence is acceptable.
    """
    import anthropic

    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)

    # .replace, not .format: the prompt contains literal JSON braces
    prompt = CLASSIFICATION_PROMPT.replace("{ocr_text}", ocr_text[:8000])  # safety truncation

    response = client.messages.create(
        model=config.CLAUDE_MODEL,
        max_tokens=config.CLAUDE_MAX_TOKENS,
        messages=[{"role": "user", "content": prompt}],
    )

    raw_text = response.content[0].text if response.content else "{}"
    raw_dict: dict[str, Any] = {
        "input": {"ocr_text_length": len(ocr_text)},
        "output_text": raw_text,
        "usage": {
            "input_tokens": response.usage.input_tokens,
            "output_tokens": response.usage.output_tokens,
        },
    }

    parsed = _parse_response(raw_text)
    return ClassificationResult(
        **parsed,
        ai_model=config.CLAUDE_MODEL,
        raw_response=raw_dict,
        detection_method="ai_text",
    )


def classify_page_vision(image_path: Path | str, ocr_text: str | None = None) -> ClassificationResult:
    """
    Classify a page by sending the page image to Claude Vision.

    Used as a fallback when OCR confidence is low.  If ocr_text is also
    provided, it's included in the prompt to give Claude both views.
    """
    import anthropic

    client = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY)
    image_path = Path(image_path)

    content: list[dict] = [
        _vision_image(image_path),
        {"type": "text", "text": VISION_PROMPT},
    ]

    # If we have OCR text too, append it as additional context
    if ocr_text and ocr_text.strip():
        content.append({
            "type": "text",
            "text": f"\n\n(OCR also extracted the following text, for reference):\n{ocr_text[:4000]}",
        })

    response = client.messages.create(
        model=config.CLAUDE_MODEL,
        max_tokens=config.CLAUDE_MAX_TOKENS,
        messages=[{"role": "user", "content": content}],
    )

    raw_text = response.content[0].text if response.content else "{}"
    raw_dict: dict[str, Any] = {
        "input": {"image_path": str(image_path), "has_ocr_text": ocr_text is not None},
        "output_text": raw_text,
        "usage": {
            "input_tokens": response.usage.input_tokens,
            "output_tokens": response.usage.output_tokens,
        },
    }

    parsed = _parse_response(raw_text)
    return ClassificationResult(
        **parsed,
        ai_model=config.CLAUDE_MODEL,
        raw_response=raw_dict,
        detection_method="ai_vision",
    )


def _vision_image(path: Path) -> dict:
    media_type = "image/jpeg" if path.suffix.lower() in (".jpg", ".jpeg") else "image/png"
    return {
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": media_type,
            "data": base64.standard_b64encode(path.read_bytes()).decode("ascii"),
        },
    }


def locate_deed_start(
    evidence_page: int, clause: str, images: dict[int, Path]
) -> dict | None:
    """Find the opening caption of the deed that contains the flagged clause."""
    import anthropic

    # Stop at gaps so a missing page cannot hide the start of a different deed.
    page_numbers = [evidence_page]
    for number in range(evidence_page - 1, evidence_page - 4, -1):
        if number not in images:
            break
        page_numbers.append(number)

    content = [{
        "type": "text",
        "text": (
            "Identify the opening page of the same deed as the flagged clause below. "
            "Look for the opening caption in the left margin, often handwritten: "
            "seller or grantor name, then 'to', then buyer or grantee name. "
            "A format example is 'Thomas C. Sprague to Rachel M. Sprague'. "
            "Locate the clause on the evidence page and follow its deed backward. "
            "A caption on the evidence page might start a different deed after the clause. "
            "Ignore earlier deeds cited by reference and captions for other deeds. "
            "Use the supplied image labels for page numbers. Return only JSON with "
            "page_number (integer), seller (string), and buyer (string), or null if "
            "the opening caption is missing, unreadable, or cannot be linked to the clause. "
            f"Evidence page: {evidence_page}. Flagged clause: {json.dumps(clause)}"
        ),
    }]
    for number in reversed(page_numbers):
        content.append({"type": "text", "text": f"Book page {number}"})
        content.append(_vision_image(images[number]))

    response = anthropic.Anthropic(api_key=config.ANTHROPIC_API_KEY).messages.create(
        model=config.CLAUDE_MODEL,
        max_tokens=256,
        messages=[{"role": "user", "content": content}],
    )
    raw_text = response.content[0].text.strip() if response.content else "null"
    raw_text = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_text)
    result = json.loads(raw_text)
    if not isinstance(result, dict):
        return None
    number = result.get("page_number")
    seller = result.get("seller")
    buyer = result.get("buyer")
    if (
        type(number) is int and number in page_numbers
        and isinstance(seller, str) and seller.strip()
        and isinstance(buyer, str) and buyer.strip()
    ):
        return {"page_number": number, "seller": seller.strip(), "buyer": buyer.strip()}
    return None


def classify_page(
    ocr_text: str,
    image_path: Path | str | None = None,
    ocr_confidence: float = 1.0,
) -> ClassificationResult | None:
    """
    Classify a single candidate page, choosing text vs. vision mode.

    Args:
        ocr_text:       Text from Tesseract or Claude Vision OCR.
        image_path:     Path to the page image (needed for vision mode).
        ocr_confidence: Tesseract confidence score (0.0–1.0).

    Returns:
        ClassificationResult if Claude finds a covenant (or is uncertain),
        None if Claude is confident there is no covenant.

    Raises:
        RuntimeError if the API call fails after retries.
    """
    # Always use vision when an image is available — old typewritten deed documents
    # are exactly the use case where Claude Vision outperforms text-only classification.
    # Cost difference is ~$1/book, negligible vs. the risk of missing a covenant.
    use_vision = image_path is not None

    for attempt in range(3):
        try:
            if use_vision:
                logger.info("Classifying page via Claude Vision (OCR conf=%.2f)", ocr_confidence)
                result = classify_page_vision(image_path, ocr_text=ocr_text)
            else:
                logger.info("Classifying page via Claude text API")
                result = classify_page_text(ocr_text)

            logger.info(
                "Classification: contains_covenant=%s confidence=%s",
                result.contains_covenant,
                result.confidence,
            )

            # Rate limit delay between API calls
            time.sleep(config.API_RATE_LIMIT_DELAY)

            return result

        except Exception as exc:
            wait = 2 ** attempt  # exponential backoff: 1s, 2s, 4s
            logger.warning(
                "Claude API error (attempt %d/3): %s. Retrying in %ds…",
                attempt + 1,
                exc,
                wait,
            )
            time.sleep(wait)

    raise RuntimeError(f"Claude API failed after 3 attempts for page")


# ── Response parsing ──────────────────────────────────────────────────────────

def _parse_response(raw_text: str) -> dict:
    """
    Parse Claude's JSON response into a structured dict.

    Claude is instructed to return only JSON, but being defensive here
    handles cases where it adds preamble or markdown fences.
    """
    # Strip markdown code fences if present
    text = raw_text.strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)

    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        # If JSON parsing fails, try to extract just the JSON object
        match = re.search(r"\{.*\}", text, re.DOTALL)
        if match:
            try:
                data = json.loads(match.group())
            except json.JSONDecodeError:
                logger.warning("Could not parse Claude response as JSON: %r", text[:200])
                # Safest default: flag with low confidence so a human looks at it
                data = {}
        else:
            logger.warning("No JSON object found in Claude response: %r", text[:200])
            data = {}

    return {
        "contains_covenant": bool(data.get("contains_covenant", True)),  # default: flag
        "confidence": str(data.get("confidence", "low")),
        "relevant_text": data.get("relevant_text") or None,
        "target_groups": list(data.get("target_groups") or []),
        "notes": str(data.get("notes") or ""),
    }
