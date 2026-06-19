"""
Manga Script Generator — Optimized single-phase
- Simple JSON structure (no extra fields that confuse Gemini)
- Focused prompt: forces scanning for small text, SFX, any-language characters
- 12 concurrent workers for speed
"""
import asyncio, base64, json, os, sys, tempfile

NUM_WORKERS = 6  # 6 concurrent = optimal for Gemini rate limits; tested ~120s for 39 pages


def main():
    data = json.loads(sys.stdin.read())
    images_b64 = data.get("images", [])
    language   = data.get("language", "en")
    psid       = data.get("psid") or os.environ.get("GEMINI_PSID", "")
    psidts     = data.get("psidts") or os.environ.get("GEMINI_PSIDTS", "")

    if not images_b64:
        print(json.dumps({"error": "No images provided"})); sys.exit(1)
    if not psid:
        print(json.dumps({"error": "GEMINI_PSID not configured"})); sys.exit(1)

    asyncio.run(generate_script(images_b64, language, psid, psidts))


def build_prompt(page_num: int, language: str) -> str:
    if language == "ar":
        return f"""أنت محلل مانهوا متخصص. أمامك الصفحة رقم {page_num}.

مسح منهجي إلزامي: ابدأ من الزاوية العلوية اليمنى وانتقل صفاً صفاً حتى أسفل الصفحة.

لكل إطار مرئي تجده بالترتيب البصري:
• صف المشهد بدقة (شخصيات، خلفية، حركة، تعابير)
• اقرأ كل نص موجود داخله:
  - فقاعات الحوار (حتى الصغيرة جداً في الزوايا)
  - صناديق التعليق والسرد
  - المؤثرات الصوتية (بالعربية أو الصينية 嗤/哒/啊 أو أي لغة)
  - أي حرف مطبوع على الصورة

قواعد غير قابلة للكسر:
✗ يُمنع تخطي أي إطار
✗ يُمنع اختراع نص غير موجود
✗ يُمنع تجاهل الحروف الصغيرة أو المؤثرات الصوتية
✓ exact_text = النص الحرفي المطابق تماماً
✓ exact_text = null فقط إذا لم يكن هناك أي نص في الإطار

أعد JSON فقط — لا نص قبله ولا بعده:
{{
  "title": "اسم القصة أو الفصل",
  "page": {page_num},
  "panels": [
    {{
      "panel_index": 1,
      "visual_description": "وصف دقيق للمشهد",
      "exact_text": "النص الحرفي كما هو أو null"
    }}
  ],
  "narration": "تعليق صوتي درامي يلخص أحداث وحوارات الصفحة كاملة",
  "duration": 6
}}

duration بين 4 و12 ثانية حسب الكثافة."""
    else:
        return f"""You are a specialized Manhwa/Manga analyst. Page {page_num}.

Mandatory systematic scan: Start top-right, move row by row to bottom-left.

For each visual panel in order:
• Describe the scene precisely (characters, background, movement, expressions)
• Read ALL text inside it:
  - Speech bubbles (even tiny ones in corners)
  - Narration/caption boxes
  - Sound effects (Arabic/Chinese 嗤/哒/啊 or any language)
  - Any character printed on the image

Unbreakable rules:
✗ Never skip any panel
✗ Never invent text that doesn't exist
✗ Never ignore small characters or sound effects
✓ exact_text = verbatim copy of text
✓ exact_text = null ONLY if no text exists in that panel

Return ONLY JSON — nothing before or after:
{{
  "title": "Story or chapter name",
  "page": {page_num},
  "panels": [
    {{
      "panel_index": 1,
      "visual_description": "precise scene description",
      "exact_text": "verbatim text or null"
    }}
  ],
  "narration": "dramatic narration covering all events and dialogue on this page",
  "duration": 6
}}

duration: 4-12 seconds based on content density."""


def _error_page(page_num: int, language: str, err: str = "") -> dict:
    return {
        "page": page_num, "panels": [],
        "narration": f"الصفحة {page_num}" if language == "ar" else f"Page {page_num}",
        "duration": 5, "title": "", "_error": err,
    }


async def process_single_page(client, image_path: str, page_idx: int, language: str) -> dict:
    page_num = page_idx + 1
    try:
        r = await client.generate_content(build_prompt(page_num, language), files=[image_path])
        if not r or not r.text:
            return _error_page(page_num, language, "empty response")

        raw = r.text.strip()
        j0, j1 = raw.find("{"), raw.rfind("}") + 1
        if j0 == -1 or j1 == 0:
            return _error_page(page_num, language, "no JSON")

        result = json.loads(raw[j0:j1])
        result["page"] = page_num
        result.setdefault("narration", f"الصفحة {page_num}" if language == "ar" else f"Page {page_num}")
        result.setdefault("duration", 6)
        result.setdefault("panels", [])

        # Normalize exact_text null strings
        null_vals = {"null", "none", "لا يوجد نص", "no text", "لا يوجد", ""}
        for p in result.get("panels", []):
            t = p.get("exact_text")
            if isinstance(t, str):
                ts = t.strip()
                p["exact_text"] = None if ts.lower() in null_vals else ts

        return result
    except json.JSONDecodeError as e:
        return _error_page(page_num, language, f"JSON error: {e}")
    except Exception as e:
        return _error_page(page_num, language, str(e))


async def worker_run(client, page_items: list, language: str) -> list:
    results = []
    for page_idx, image_path in page_items:
        results.append(await process_single_page(client, image_path, page_idx, language))
    return results


async def generate_script(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient
    tmp_dir = tempfile.mkdtemp(prefix="manga_")
    try:
        paths = []
        for i, b64 in enumerate(images_b64):
            p = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(p, "wb") as f:
                f.write(base64.b64decode(b64))
            paths.append(p)

        total   = len(paths)
        workers = min(NUM_WORKERS, total)

        async def init_client():
            c = GeminiClient(psid, psidts or None)
            await c.init(timeout=30, auto_close=True, close_delay=900, auto_refresh=False)
            return c

        clients = await asyncio.gather(*[init_client() for _ in range(workers)])

        buckets = [[] for _ in range(workers)]
        for i, path in enumerate(paths):
            buckets[i % workers].append((i, path))

        all_results = await asyncio.gather(*[
            worker_run(clients[w], buckets[w], language) for w in range(workers)
        ])

        combined = sorted(
            [r for batch in all_results for r in batch],
            key=lambda x: x.get("page", 0)
        )

        title  = next((r.get("title", "") for r in combined if r.get("title")), "")
        script = [
            {"page": r["page"], "panels": r.get("panels", []),
             "narration": r.get("narration", ""), "duration": r.get("duration", 6)}
            for r in combined
        ][:total]

        print(json.dumps({"title": title, "script": script}, ensure_ascii=False))

    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False)); sys.exit(1)
    finally:
        import shutil; shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
