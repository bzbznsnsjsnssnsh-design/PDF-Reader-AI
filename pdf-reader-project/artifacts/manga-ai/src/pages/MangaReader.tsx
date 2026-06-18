import { useState, useRef, useCallback, useEffect } from "react";
import * as pdfjsLib from "pdfjs-dist";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

const API = "/api";
const LS_PSID = "manga_psid";
const LS_PSIDTS = "manga_psidts";

function parseCookies(text: string): { psid: string; psidts: string } {
  let psid = "";
  let psidts = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("#") || !line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const name = parts[5];
    const value = parts[6];
    if (name === "__Secure-1PSID") psid = value.trim();
    if (name === "__Secure-1PSIDTS") psidts = value.trim();
  }
  return { psid, psidts };
}

type State = "idle" | "extracting" | "analyzing" | "done" | "error";

export default function MangaReader() {
  const [state, setState] = useState<State>("idle");
  const [summary, setSummary] = useState("");
  const [pageCount, setPageCount] = useState(0);
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [language, setLanguage] = useState<"en" | "ar">("en");
  const [speaking, setSpeaking] = useState(false);
  const [showCookiePanel, setShowCookiePanel] = useState(false);
  const [cookieText, setCookieText] = useState("");
  const [psid, setPsid] = useState(() => localStorage.getItem(LS_PSID) ?? "");
  const [psidts, setPsidts] = useState(() => localStorage.getItem(LS_PSIDTS) ?? "");
  const [cookieSaved, setCookieSaved] = useState(false);
  const [serverHasCookies, setServerHasCookies] = useState<boolean | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch(`${API}/manga/cookie-status`)
      .then((r) => r.json())
      .then((d) => setServerHasCookies(d.configured))
      .catch(() => setServerHasCookies(false));
  }, []);

  useEffect(() => {
    if (serverHasCookies === false && !psid) {
      setShowCookiePanel(true);
    }
  }, [serverHasCookies, psid]);

  const cookiesReady = psid || serverHasCookies === true;

  const saveCookies = () => {
    const extracted = parseCookies(cookieText);
    const finalPsid = extracted.psid || psid;
    const finalPsidts = extracted.psid ? extracted.psidts : psidts;
    if (!finalPsid) return;
    localStorage.setItem(LS_PSID, finalPsid);
    localStorage.setItem(LS_PSIDTS, finalPsidts);
    setPsid(finalPsid);
    setPsidts(finalPsidts);
    setCookieSaved(true);
    setTimeout(() => {
      setCookieSaved(false);
      setShowCookiePanel(false);
    }, 1500);
  };

  const deleteCookies = () => {
    localStorage.removeItem(LS_PSID);
    localStorage.removeItem(LS_PSIDTS);
    setPsid("");
    setPsidts("");
    setCookieText("");
    setCookieSaved(false);
  };

  const extractPages = async (file: File): Promise<string[]> => {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const total = Math.min(pdf.numPages, 20);
    const images: string[] = [];
    const thumbs: string[] = [];
    for (let i = 1; i <= total; i++) {
      const page = await pdf.getPage(i);
      const viewport = page.getViewport({ scale: 1.0 });
      const scale = Math.min(512 / viewport.width, 512 / viewport.height, 1);
      const scaled = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = scaled.width;
      canvas.height = scaled.height;
      const ctx = canvas.getContext("2d")!;
      await page.render({ canvasContext: ctx, viewport: scaled }).promise;
      const dataUrl = canvas.toDataURL("image/png");
      images.push(dataUrl.split(",")[1]);
      if (i <= 6) thumbs.push(dataUrl);
    }
    setThumbnails(thumbs);
    return images;
  };

  const handleFile = useCallback(async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setError("الرجاء رفع ملف PDF فقط");
      setState("error");
      return;
    }
    setSummary("");
    setError("");
    setThumbnails([]);
    try {
      setState("extracting");
      const images = await extractPages(file);
      setPageCount(images.length);
      setState("analyzing");
      const res = await fetch(`${API}/manga/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ images, language, psid, psidts }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Analysis failed");
      setSummary(data.summary);
      setState("done");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "حدث خطأ غير متوقع");
      setState("error");
    }
  }, [language, psid, psidts]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const speak = () => {
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    const utt = new SpeechSynthesisUtterance(summary);
    utt.lang = language === "ar" ? "ar-SA" : "en-US";
    utt.rate = 0.9;
    utt.onend = () => setSpeaking(false);
    utt.onerror = () => setSpeaking(false);
    setSpeaking(true);
    window.speechSynthesis.speak(utt);
  };

  const statusLabel = psid
    ? "✅ كوكيز محفوظة (متصفح)"
    : serverHasCookies
    ? "✅ كوكيز جاهزة (server)"
    : serverHasCookies === false
    ? "⚠️ أضف كوكيز"
    : "…";

  const statusClass = cookiesReady
    ? "border-green-500/30 text-green-400 bg-green-500/10 hover:bg-green-500/20"
    : "border-yellow-500/30 text-yellow-400 bg-yellow-500/10 hover:bg-yellow-500/20";

  return (
    <div className="min-h-screen bg-[#0f0f1a] text-white">
      <header className="border-b border-white/10 px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <span className="text-2xl">📖</span>
          <h1 className="text-xl font-bold bg-gradient-to-r from-purple-400 to-pink-400 bg-clip-text text-transparent">
            Manga AI Reader
          </h1>
        </div>
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowCookiePanel(true)}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${statusClass}`}
          >
            ⚙️ {statusLabel}
          </button>
          <div className="flex items-center gap-1 bg-white/5 rounded-lg p-1">
            <button
              onClick={() => setLanguage("en")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-all ${language === "en" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}
            >EN</button>
            <button
              onClick={() => setLanguage("ar")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-all ${language === "ar" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}
            >AR</button>
          </div>
        </div>
      </header>

      {showCookiePanel && (
        <div
          className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4"
          onClick={(e) => { if (e.target === e.currentTarget && cookiesReady) setShowCookiePanel(false); }}
        >
          <div className="bg-[#16162a] border border-purple-500/30 rounded-2xl p-6 max-w-lg w-full space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-purple-300">⚙️ كوكيز Gemini</h2>
              {cookiesReady && (
                <button onClick={() => setShowCookiePanel(false)} className="text-white/40 hover:text-white text-xl">✕</button>
              )}
            </div>

            {serverHasCookies && (
              <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-sm text-green-300 flex items-center gap-2">
                ✅ الـ server عنده كوكيز جاهزة — يمكنك رفع المانغا مباشرة بدون إضافة أي شيء.
              </div>
            )}

            <div className="bg-white/5 rounded-xl p-4 text-sm text-white/60 space-y-2">
              <p className="font-medium text-white/80">كيف أحصل على الكوكيز؟</p>
              <ol className="list-decimal list-inside space-y-1">
                <li>افتح <span className="text-purple-300">gemini.google.com</span> وسجل الدخول</li>
                <li>ثبّت إضافة <span className="text-purple-300">EditThisCookie</span> أو <span className="text-purple-300">Cookie-Editor</span></li>
                <li>صدّر الكوكيز بصيغة <span className="text-purple-300">Netscape</span></li>
                <li>الصق النص كاملاً هنا — سيتم استخراج الكوكيز تلقائياً</li>
              </ol>
            </div>

            <div>
              <label className="text-xs text-white/50 uppercase tracking-wider mb-2 block">الصق ملف الكوكيز (Netscape format)</label>
              <textarea
                value={cookieText}
                onChange={(e) => setCookieText(e.target.value)}
                placeholder={"# Netscape HTTP Cookie File\n.google.com\tTRUE\t/\tTRUE\t...\t__Secure-1PSID\tg.a000..."}
                rows={5}
                className="w-full bg-black/30 border border-white/10 rounded-xl p-3 text-xs text-white/80 font-mono resize-none focus:outline-none focus:border-purple-500/50 placeholder-white/20"
              />
              {cookieText && (() => {
                const ex = parseCookies(cookieText);
                return (
                  <div className="mt-2 text-xs space-y-1">
                    <div className={`flex items-center gap-2 ${ex.psid ? "text-green-400" : "text-red-400"}`}>
                      {ex.psid ? "✅" : "❌"} __Secure-1PSID: {ex.psid ? ex.psid.slice(0, 24) + "…" : "لم يُعثر عليه"}
                    </div>
                    <div className={`flex items-center gap-2 ${ex.psidts ? "text-green-400" : "text-white/30"}`}>
                      {ex.psidts ? "✅" : "ℹ️"} __Secure-1PSIDTS: {ex.psidts ? ex.psidts.slice(0, 24) + "…" : "اختياري"}
                    </div>
                  </div>
                );
              })()}
            </div>

            {psid && (
              <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-xs text-green-300">
                <p className="font-medium mb-1">محفوظ في المتصفح:</p>
                <p className="font-mono">{psid.slice(0, 30)}…</p>
              </div>
            )}

            <div className="flex gap-3">
              <button
                onClick={saveCookies}
                disabled={!cookieText.trim()}
                className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 disabled:opacity-40 font-medium text-sm transition-all"
              >
                {cookieSaved ? "✅ تم الحفظ!" : "💾 استخراج وحفظ"}
              </button>
              {psid && (
                <button
                  onClick={deleteCookies}
                  className="px-4 py-2.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 text-red-400 text-sm transition-all border border-red-500/20"
                >
                  🗑️ حذف
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <main className="max-w-3xl mx-auto px-6 py-10 space-y-8">
        {(state === "idle" || state === "error") && (
          <div
            onDrop={onDrop}
            onDragOver={(e) => e.preventDefault()}
            onClick={() => fileRef.current?.click()}
            className="border-2 border-dashed border-purple-500/40 rounded-2xl p-16 text-center cursor-pointer hover:border-purple-400 hover:bg-purple-500/5 transition-all group"
          >
            <div className="text-6xl mb-4 group-hover:scale-110 transition-transform">📚</div>
            <p className="text-white/80 text-lg font-medium mb-2">ارفع ملف PDF للمانغا</p>
            <p className="text-white/40 text-sm">اسحب وأفلت أو اضغط للاختيار • حد 20 صفحة</p>
            <input
              ref={fileRef}
              type="file"
              accept=".pdf"
              className="hidden"
              onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
            />
            {state === "error" && (
              <p className="mt-4 text-red-400 text-sm bg-red-500/10 rounded-lg px-4 py-2">⚠️ {error}</p>
            )}
          </div>
        )}

        {(state === "extracting" || state === "analyzing") && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-10 text-center space-y-4">
            <div className="w-12 h-12 rounded-full border-4 border-purple-500 border-t-transparent animate-spin mx-auto" />
            <p className="text-white/80 font-medium">
              {state === "extracting" ? "⚙️ جاري استخراج الصفحات..." : "🤖 Gemini يحلل المانغا..."}
            </p>
            {pageCount > 0 && <p className="text-white/40 text-sm">{pageCount} صفحة</p>}
          </div>
        )}

        {thumbnails.length > 0 && (
          <div>
            <p className="text-white/50 text-xs uppercase tracking-wider mb-3">معاينة الصفحات</p>
            <div className="flex gap-2 overflow-x-auto pb-2">
              {thumbnails.map((t, i) => (
                <img key={i} src={t} alt={`Page ${i + 1}`} className="h-24 w-auto rounded-lg border border-white/10 flex-shrink-0 object-cover" />
              ))}
            </div>
          </div>
        )}

        {state === "done" && summary && (
          <div className="rounded-2xl bg-gradient-to-br from-purple-900/30 to-pink-900/20 border border-purple-500/30 p-6 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-lg font-bold text-purple-300">ملخص القصة</h2>
              <div className="flex gap-2">
                <button
                  onClick={speak}
                  className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${speaking ? "bg-pink-600 hover:bg-pink-700" : "bg-purple-600 hover:bg-purple-700"}`}
                >
                  {speaking ? "⏹ إيقاف" : "🔊 اقرأ بصوت"}
                </button>
                <button
                  onClick={() => { setState("idle"); setSummary(""); setThumbnails([]); }}
                  className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-all"
                >
                  ملف جديد
                </button>
              </div>
            </div>
            <p className="text-white/90 leading-relaxed text-base" dir={language === "ar" ? "rtl" : "ltr"}>
              {summary}
            </p>
            <p className="text-white/30 text-xs">{pageCount} صفحة تم تحليلها</p>
          </div>
        )}
      </main>
    </div>
  );
}
