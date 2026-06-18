import asyncio
import base64
import json
import os
import sys
import tempfile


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
        print(json.dumps({"error": "GEMINI_PSID not configured. Please add your cookies in the app settings."}))
        sys.exit(1)

    asyncio.run(analyze(images_b64, language, psid, psidts))


async def analyze(images_b64, language, psid, psidts):
    from gemini_webapi import GeminiClient

    tmp_dir = tempfile.mkdtemp(prefix="manga_")
    image_paths = []

    try:
        for i, b64 in enumerate(images_b64[:20]):
            img_bytes = base64.b64decode(b64)
            path = os.path.join(tmp_dir, f"page_{i:03d}.png")
            with open(path, "wb") as f:
                f.write(img_bytes)
            image_paths.append(path)

        client = GeminiClient(psid, psidts if psidts else None)
        await client.init(timeout=30, auto_close=True, close_delay=120, auto_refresh=False)

        if language == "ar":
            prompt = (
                "أنا أعطيك تسلسلاً من صفحات المانغا. "
                "اكتب لي ملخصاً قصيراً ومثيراً بأسلوب القصص (200 كلمة كحد أقصى). "
                "لا تخترع أحداثاً، فقط لخص ما يحدث في الصفحات. "
                "اكتب الملخص باللغة العربية."
            )
        else:
            prompt = (
                "I am giving you a sequence of pages from a manga. "
                "Please write a SHORT, CONCISE summary of all the pages in a story-telling tone (MAXIMUM 200 WORDS). "
                "I don't want you to invent new things, just summarize what is happening in the pages provided. "
                "Make it engaging with direct quotes from intense moments."
            )

        response = await client.generate_content(prompt, files=image_paths)
        summary = response.text if response and response.text else "Could not generate summary."

        print(json.dumps({"summary": summary, "pageCount": len(image_paths)}))

    except Exception as e:
        print(json.dumps({"error": str(e)}))
        sys.exit(1)

    finally:
        import shutil
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
