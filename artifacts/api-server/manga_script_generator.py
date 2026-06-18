"""
Manga Script Generator - Processes 1 page per Gemini call with concurrent workers.
This ensures accurate panel-order reading and text extraction per page.
"""
import asyncio
import base64
import json
import os
import sys
import tempfile

NUM_WORKERS = 3  # Concurrent Gemini sessions for speed


def main():
    data = json.loads(sys.stdin.read())
    images_b64 = data.get("images", [])
    language = data.get("language", "en")
    psid = data.get("psid") or os.environ.get("GEMINI_PSID", "")
    psidts = data.get("psidts") or os.environ.get("GEMINI_PSIDTS", "")

    if not images_b64:
        print(json.dumps({"error": "No images provided"}))
        sys.exit(1)
    if not psid:
        print(json.dumps({"error": "GEMINI_PSID not configured."}))
        sys.exit(1)

    asyncio.run(generate_script(images_b64, language, psid, psidts))


def build_single_page_prompt(page_num: int, language: str) -> str:
    if language == "ar":
        return f"""أنت خبير محترف في تحليل وقراءة صفحات المانجا والمانهوا (Manga/Manhua Analyst).

أمامك الصفحة رقم {page_num} من المانهوا.

مهمتك هي تحليل هذه الصفحة خطوة بخطوة والتنقل بين الإطارات (Panels) بترتيب تصاعدي دقيق بناءً على الأرقام الموجودة داخل دوائر صغيرة في زوايا الإطارات.

لكل إطار قم بما يلي:
1. الوصف البصري والشكل: وصف دقيق للخلفية، الشخصيات، الأجواء، المؤثرات البصرية.
2. النص المكتوب (إن وجد): استخراج وقراءة الكلام أو النص الموجود داخل الإطار حرفياً كما هو بدون تعديل.
3. شرح محتوى الإطار: ما يحدث وربطه بالسياق.

بناءً على هذا التحليل الدقيق، اكتب تعليقاً صوتياً درامياً يلخص الصفحة كاملة.

تنبيهات صارمة:
- اقرأ الإطارات بالترتيب التصاعدي الدقيق للأرقام الموجودة في الصورة فقط
- اقرأ كل كلمة مكتوبة داخل الإطار دون إسقاط أي حرف
- لا تخترع نصاً، فقط اقرأ ما هو موجود

أعد JSON فقط بهذا الشكل بالضبط:
{{"title": "اسم القصة أو الفصل", "page": {page_num}, "narration": "التعليق الصوتي الدرامي الشامل للصفحة", "duration": 6}}

- duration بين 4 و 10 ثوانٍ حسب كثافة المحتوى
- أعد JSON فقط، لا تضف أي نص آخر"""
    else:
        return f"""You are an expert Manga/Manhua Analyst.

Analyze page {page_num} step by step, navigating through panels in strict ascending numerical order based on the numbers in small circles at panel corners.

For each panel:
1. Visual description: background, characters, atmosphere, visual effects
2. Written text (verbatim): extract ALL text exactly as written — speech bubbles, text boxes, sound effects
3. Content explanation: what happens and its connection to the overall scene

Rules:
- Follow panel numbers in strict ascending order
- Read EVERY word written, do not skip any text
- Do not invent text that is not there

Return ONLY valid JSON:
{{"title": "Story or chapter name", "page": {page_num}, "narration": "Dramatic narrative summary of this page", "duration": 6}}

- duration 4-10 seconds based on content density
- Return ONLY JSON, nothing else"""


async def process_single_page(client, image_path: str, page_idx: int, language: str) -> dict:
    """Process one manga page — accurate panel-order analysis."""
    prompt = build_single_page_prompt(page_idx + 1, language)
    try:
        response = await client.generate_content(prompt, files=[image_path])
        raw = response.text if response and response.text else ""

        json_start = raw.find("{")
        json_end = raw.rfind("}") + 1
        if json_start == -1 or json_end == 0:
            raise ValueError(f"No JSON for page {page_idx + 1}")

        result = json.loads(raw[json_start:json_end])
        result["page"] = page_idx + 1  # Ensure correct page number
        if "narration" not in result:
            result["narration"] = f"الصفحة {page_idx + 1}" if language == "ar" else f"Page {page_idx + 1}"
        if "duration" not in result:
            result["duration"] = 6
        return result
    except Exception as e:
        return {
            "page": page_idx + 1,
            "narration": f"الصفحة {page_idx + 1}" if language == "ar" else f"Page {page_idx + 1}",
            "duration": 5,
            "title": "",
            "_error": str(e)
        }


async def worker_process(client, page_items: list, language: str) -> list:
    """Worker that processes assigned pages sequentially."""
    results = []
    for page_idx, image_path in page_items:
        result = await process_single_page(client, image_path, page_idx, language)
        results.append(result)
        await asyncio.sleep(0.3)  # Small delay to avoid rate limiting
    return results


async def generate_script(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_script_")
    try:
        # Save all images to disk
        all_image_paths = []
        for i, b64 in enumerate(images_b64):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:04d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            all_image_paths.append(path)

        total = len(all_image_paths)
        workers = min(NUM_WORKERS, total)

        # Initialize concurrent Gemini clients
        clients = []
        for _ in range(workers):
            c = GeminiClient(psid, psidts if psidts else None)
            await c.init(timeout=30, auto_close=True, close_delay=600, auto_refresh=False)
            clients.append(c)
            await asyncio.sleep(0.5)  # Stagger client initialization

        # Distribute pages across workers (round-robin)
        worker_pages = [[] for _ in range(workers)]
        for i, path in enumerate(all_image_paths):
            worker_pages[i % workers].append((i, path))

        # Run workers concurrently
        worker_tasks = [
            worker_process(clients[w], worker_pages[w], language)
            for w in range(workers)
        ]
        all_worker_results = await asyncio.gather(*worker_tasks)

        # Merge and sort by page number
        combined = []
        for worker_results in all_worker_results:
            combined.extend(worker_results)
        combined.sort(key=lambda x: x.get("page", 0))

        # Extract title and build final script
        title = next((r.get("title", "") for r in combined if r.get("title")), "")
        script = [
            {
                "page": r["page"],
                "narration": r.get("narration", ""),
                "duration": r.get("duration", 6)
            }
            for r in combined
        ]

        final = {"title": title, "script": script[:total]}
        print(json.dumps(final, ensure_ascii=False))

    except Exception as e:
        print(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.exit(1)
    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
