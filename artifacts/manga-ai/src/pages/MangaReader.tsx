import { useState, useRef, useCallback, useEffect } from "react";
import * as pdfjsLib from "pdfjs-dist";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "pdfjs-dist/build/pdf.worker.min.mjs",
  import.meta.url
).toString();

const API = "/api";
const LS_PSID = "manga_psid";
const LS_PSIDTS = "manga_psidts";
const LS_VOICE = "manga_voice";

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

interface ScriptPage { page: number; narration: string; duration: number; }
interface MangaScript { title: string; script: ScriptPage[]; }
type State = "idle" | "extracting" | "analyzing" | "done" | "error";
type Mode = "page-by-page" | "summary";

const ARABIC_VOICE_OPTIONS = [
  { key: "هدى (أنثى - السعودية)", label: "هدى - أنثى 🇸🇦" },
  { key: "حامد (ذكر - السعودية)", label: "حامد - ذكر 🇸🇦" },
  { key: "سلمى (أنثى - مصر)", label: "سلمى - أنثى 🇪🇬" },
  { key: "شاكر (ذكر - مصر)", label: "شاكر - ذكر 🇪🇬" },
];

const ARABIC_EDGE_VOICE_MAP: Record<string, string> = {
  "هدى (أنثى - السعودية)": "ar-SA-ZariyahNeural",
  "حامد (ذكر - السعودية)": "ar-SA-HamedNeural",
  "سلمى (أنثى - مصر)": "ar-EG-SalmaNeural",
  "شاكر (ذكر - مصر)": "ar-EG-ShakirNeural",
};

function getBrowserVoice(edgeVoiceKey: string): SpeechSynthesisVoice | null {
  const all = window.speechSynthesis.getVoices();
  const edgeName = ARABIC_EDGE_VOICE_MAP[edgeVoiceKey] ?? "";
  const shortName = edgeName.replace("Neural", "").replace("ar-SA-", "").replace("ar-EG-", "");
  return (
    all.find((v) => v.name.includes(edgeName)) ??
    all.find((v) => v.name.toLowerCase().includes(shortName.toLowerCase())) ??
    all.find((v) => v.lang.startsWith("ar")) ??
    null
  );
}

/** Render a PDF page to a base64 JPEG at given scale */
async function renderPage(pdfPage: pdfjsLib.PDFPageProxy, scale: number): Promise<string> {
  const viewport = pdfPage.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext("2d")!;
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL("image/jpeg", 0.92).split(",")[1];
}

export default function MangaReader() {
  const [state, setState] = useState<State>("idle");
  const [mode, setMode] = useState<Mode>("page-by-page");
  const [summary, setSummary] = useState("");
  const [script, setScript] = useState<MangaScript | null>(null);
  const [currentPage, setCurrentPage] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [allThumbs, setAllThumbs] = useState<string[]>([]);
  const [allImages, setAllImages] = useState<string[]>([]);       // 768px — for Gemini
  const [allVideoImages, setAllVideoImages] = useState<string[]>([]); // 1080p — for video
  const [error, setError] = useState("");
  const [language, setLanguage] = useState<"en" | "ar">("ar");
  const [speaking, setSpeaking] = useState(false);
  const [isAutoPlaying, setIsAutoPlaying] = useState(false);
  const [videoLoading, setVideoLoading] = useState(false);
  const [videoProgress, setVideoProgress] = useState("");
  const [showCookiePanel, setShowCookiePanel] = useState(false);
  const [cookieText, setCookieText] = useState("");
  const [psid, setPsid] = useState(() => localStorage.getItem(LS_PSID) ?? "");
  const [psidts, setPsidts] = useState(() => localStorage.getItem(LS_PSIDTS) ?? "");
  const [cookieSaved, setCookieSaved] = useState(false);
  const [serverHasCookies, setServerHasCookies] = useState<boolean | null>(null);
  const [selectedVoice, setSelectedVoice] = useState(() => localStorage.getItem(LS_VOICE) ?? ARABIC_VOICE_OPTIONS[0].key);
  const [extractProgress, setExtractProgress] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const autoPlayRef = useRef(false);
  const speechCancelRef = useRef(false);

  useEffect(() => {
    fetch(`${API}/manga/cookie-status`)
      .then((r) => r.json())
      .then((d) => setServerHasCookies(d.configured))
      .catch(() => setServerHasCookies(false));
  }, []);

  useEffect(() => {
    if (serverHasCookies === false && !psid) setShowCookiePanel(true);
  }, [serverHasCookies, psid]);

  const cookiesReady = psid || serverHasCookies === true;

  const saveCookies = () => {
    const extracted = parseCookies(cookieText);
    const finalPsid = extracted.psid || psid;
    const finalPsidts = extracted.psid ? extracted.psidts : psidts;
    if (!finalPsid) return;
    localStorage.setItem(LS_PSID, finalPsid);
    localStorage.setItem(LS_PSIDTS, finalPsidts);
    setPsid(finalPsid); setPsidts(finalPsidts); setCookieSaved(true);
    setTimeout(() => { setCookieSaved(false); setShowCookiePanel(false); }, 1500);
  };
  const deleteCookies = () => {
    localStorage.removeItem(LS_PSID); localStorage.removeItem(LS_PSIDTS);
    setPsid(""); setPsidts(""); setCookieText(""); setCookieSaved(false);
  };
  const selectVoice = (key: string) => { setSelectedVoice(key); localStorage.setItem(LS_VOICE, key); };

  const extractPages = async (file: File) => {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const total = pdf.numPages;
    const thumbs: string[] = [];
    const images: string[] = [];   // 768px for Gemini
    const videoImgs: string[] = []; // Full res for video

    for (let i = 1; i <= total; i++) {
      setExtractProgress(Math.round((i / total) * 100));
      const pdfPage = await pdf.getPage(i);
      const nativeViewport = pdfPage.getViewport({ scale: 1 });

      // Thumbnail: max 280px wide
      const thumbScale = Math.min(280 / nativeViewport.width, 280 / nativeViewport.height, 1);
      thumbs.push("data:image/jpeg;base64," + await renderPage(pdfPage, thumbScale));

      // Gemini image: max 768px (good for analysis)
      const geminiScale = Math.min(768 / nativeViewport.width, 768 / nativeViewport.height, 1);
      images.push(await renderPage(pdfPage, geminiScale));

      // Video image: max 1080px (higher quality for video)
      const videoScale = Math.min(1080 / nativeViewport.width, 1080 / nativeViewport.height, 1.5);
      videoImgs.push(await renderPage(pdfPage, videoScale));
    }
    return { thumbs, images, videoImgs };
  };

  const stopSpeech = useCallback(() => {
    speechCancelRef.current = true;
    autoPlayRef.current = false;
    setIsAutoPlaying(false);
    window.speechSynthesis.cancel();
    setSpeaking(false);
  }, []);

  /**
   * Speak text and wait until BOTH the speech ends AND the minimum duration elapses.
   * This prevents the page from advancing before the narration is finished.
   */
  const speakText = useCallback((text: string, durationSeconds = 5): Promise<void> => {
    return new Promise((resolve) => {
      if (!text.trim()) {
        setTimeout(resolve, durationSeconds * 1000);
        return;
      }

      speechCancelRef.current = false;
      window.speechSynthesis.cancel();

      const utt = new SpeechSynthesisUtterance(text);
      utt.lang = language === "ar" ? "ar-SA" : "en-US";
      utt.rate = 0.85;

      if (language === "ar") {
        const v = getBrowserVoice(selectedVoice);
        if (v) utt.voice = v;
      }

      // Minimum display time = script duration (in ms)
      const minMs = durationSeconds * 1000;
      const startTime = Date.now();

      let speechFinished = false;
      let timerFinished = false;
      let resolved = false;

      const tryResolve = () => {
        if (resolved || speechCancelRef.current) {
          if (!resolved) { resolved = true; setSpeaking(false); resolve(); }
          return;
        }
        if (speechFinished && timerFinished) {
          resolved = true;
          setSpeaking(false);
          resolve();
        }
      };

      // Timer: ensures the page stays for at least `durationSeconds`
      setTimeout(() => { timerFinished = true; tryResolve(); }, minMs);

      // Absolute safety: resolve after 3× the duration at most
      setTimeout(() => {
        if (!resolved) { resolved = true; setSpeaking(false); resolve(); }
      }, Math.max(minMs * 3, 30000));

      utt.onstart = () => { setSpeaking(true); };
      utt.onend = () => { speechFinished = true; tryResolve(); };
      utt.onerror = () => {
        // On error, wait remaining time then resolve
        speechFinished = true;
        const elapsed = Date.now() - startTime;
        const remaining = Math.max(minMs - elapsed, 0);
        setTimeout(() => { timerFinished = true; tryResolve(); }, remaining);
      };

      window.speechSynthesis.speak(utt);
    });
  }, [language, selectedVoice]);

  const handleFile = useCallback(async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setError("الرجاء رفع ملف PDF فقط"); setState("error"); return;
    }
    setSummary(""); setError(""); setAllThumbs([]); setAllImages([]); setAllVideoImages([]);
    setScript(null); setCurrentPage(0); setExtractProgress(0);
    stopSpeech();

    try {
      setState("extracting");
      const { thumbs, images, videoImgs } = await extractPages(file);
      setPageCount(images.length);
      setAllThumbs(thumbs);
      setAllImages(images);
      setAllVideoImages(videoImgs);
      setState("analyzing");

      if (mode === "page-by-page") {
        const res = await fetch(`${API}/manga/script`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images, language, psid, psidts }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Script generation failed");
        setScript(data);
        setCurrentPage(0);
      } else {
        const res = await fetch(`${API}/manga/analyze`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images, language, psid, psidts }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Analysis failed");
        setSummary(data.summary);
      }
      setState("done");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "حدث خطأ غير متوقع");
      setState("error");
    }
  }, [language, psid, psidts, mode, stopSpeech]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const startAutoPlay = async () => {
    if (!script) return;
    autoPlayRef.current = true;
    speechCancelRef.current = false;
    setIsAutoPlaying(true);

    for (let i = currentPage; i < script.script.length; i++) {
      if (!autoPlayRef.current) break;

      setCurrentPage(i);
      const entry = script.script[i];
      const narration = entry?.narration ?? "";
      const duration = entry?.duration ?? 5;

      // Wait for both TTS completion AND minimum display duration
      await speakText(narration, duration);

      if (!autoPlayRef.current) break;
      // Short pause between pages
      await new Promise((r) => setTimeout(r, 300));
    }

    autoPlayRef.current = false;
    setIsAutoPlaying(false);
    setSpeaking(false);
  };

  const goToPage = (idx: number) => { stopSpeech(); setCurrentPage(idx); };
  const nextPage = () => { stopSpeech(); setCurrentPage((p) => Math.min(p + 1, (script?.script.length ?? 1) - 1)); };
  const prevPage = () => { stopSpeech(); setCurrentPage((p) => Math.max(p - 1, 0)); };

  const downloadVideo = async () => {
    if (!script || !allVideoImages.length) return;
    setVideoLoading(true);
    setVideoProgress("جاري إنشاء الفيديو بجودة عالية... (قد يستغرق عدة دقائق)");
    try {
      const res = await fetch(`${API}/manga/video`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          script: script.script,
          images: allVideoImages, // Use high-res images for video
          language,
          voice: selectedVoice,
        }),
      });
      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "فشل إنشاء الفيديو");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${script.title || "manga-summary"}.mp4`;
      a.click();
      URL.revokeObjectURL(url);
      setVideoProgress("✅ تم تنزيل الفيديو!");
      setTimeout(() => setVideoProgress(""), 3000);
    } catch (e: unknown) {
      setVideoProgress("❌ " + (e instanceof Error ? e.message : "فشل إنشاء الفيديو"));
      setTimeout(() => setVideoProgress(""), 6000);
    } finally {
      setVideoLoading(false);
    }
  };

  const statusLabel = psid ? "✅ كوكيز محفوظة" : serverHasCookies ? "✅ كوكيز الـServer" : "⚠️ أضف كوكيز";
  const statusClass = cookiesReady
    ? "border-green-500/30 text-green-400 bg-green-500/10 hover:bg-green-500/20"
    : "border-yellow-500/30 text-yellow-400 bg-yellow-500/10 hover:bg-yellow-500/20";
  const currentScriptPage = script?.script[currentPage];
  const currentThumb = allThumbs[currentPage];

  return (
    <div className="min-h-screen bg-[#0f0f1a] text-white" dir="rtl">
      <header className="border-b border-white/10 px-4 py-3 flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <span className="text-2xl">📖</span>
          <h1 className="text-lg font-bold bg-gradient-to-r from-purple-400 to-pink-400 bg-clip-text text-transparent">
            Manga AI Reader
          </h1>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button onClick={() => setShowCookiePanel(true)} className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${statusClass}`}>
            ⚙️ {statusLabel}
          </button>
          <div className="flex items-center gap-1 bg-white/5 rounded-lg p-1">
            <button onClick={() => setLanguage("ar")} className={`px-3 py-1 rounded-md text-sm font-medium transition-all ${language === "ar" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}>AR</button>
            <button onClick={() => setLanguage("en")} className={`px-3 py-1 rounded-md text-sm font-medium transition-all ${language === "en" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}>EN</button>
          </div>
          <div className="flex items-center gap-1 bg-white/5 rounded-lg p-1">
            <button onClick={() => setMode("page-by-page")} className={`px-3 py-1 rounded-md text-xs font-medium transition-all ${mode === "page-by-page" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}>صفحة بصفحة</button>
            <button onClick={() => setMode("summary")} className={`px-3 py-1 rounded-md text-xs font-medium transition-all ${mode === "summary" ? "bg-purple-600 text-white" : "text-white/60 hover:text-white"}`}>ملخص</button>
          </div>
        </div>
      </header>

      {showCookiePanel && (
        <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget && cookiesReady) setShowCookiePanel(false); }}>
          <div className="bg-[#16162a] border border-purple-500/30 rounded-2xl p-6 max-w-lg w-full space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold text-purple-300">⚙️ كوكيز Gemini</h2>
              {cookiesReady && <button onClick={() => setShowCookiePanel(false)} className="text-white/40 hover:text-white text-xl">✕</button>}
            </div>
            {serverHasCookies && <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-sm text-green-300">✅ الـ server عنده كوكيز جاهزة</div>}
            <div className="bg-white/5 rounded-xl p-4 text-sm text-white/60 space-y-1">
              <p className="font-medium text-white/80">كيف أحصل على الكوكيز؟</p>
              <ol className="list-decimal list-inside space-y-1">
                <li>افتح <span className="text-purple-300">gemini.google.com</span> وسجل الدخول</li>
                <li>ثبّت إضافة <span className="text-purple-300">Cookie-Editor</span></li>
                <li>صدّر الكوكيز بصيغة <span className="text-purple-300">Netscape</span></li>
                <li>الصق النص كاملاً هنا</li>
              </ol>
            </div>
            <div>
              <label className="text-xs text-white/50 mb-2 block">الصق ملف الكوكيز (Netscape format)</label>
              <textarea value={cookieText} onChange={(e) => setCookieText(e.target.value)} rows={5} className="w-full bg-black/30 border border-white/10 rounded-xl p-3 text-xs text-white/80 font-mono resize-none focus:outline-none focus:border-purple-500/50" placeholder="# Netscape HTTP Cookie File..." />
              {cookieText && (() => { const ex = parseCookies(cookieText); return (<div className="mt-2 text-xs"><div className={ex.psid ? "text-green-400" : "text-red-400"}>{ex.psid ? "✅" : "❌"} __Secure-1PSID: {ex.psid ? ex.psid.slice(0, 24) + "…" : "لم يُعثر"}</div></div>); })()}
            </div>
            {psid && <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-xs text-green-300"><p className="font-medium mb-1">محفوظ:</p><p className="font-mono">{psid.slice(0, 30)}…</p></div>}
            <div className="flex gap-3">
              <button onClick={saveCookies} disabled={!cookieText.trim()} className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 disabled:opacity-40 font-medium text-sm">{cookieSaved ? "✅ تم الحفظ!" : "💾 استخراج وحفظ"}</button>
              {psid && <button onClick={deleteCookies} className="px-4 py-2.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 text-red-400 text-sm border border-red-500/20">🗑️ حذف</button>}
            </div>
          </div>
        </div>
      )}

      <main className="max-w-4xl mx-auto px-4 py-6 space-y-5">

        {language === "ar" && state !== "extracting" && state !== "analyzing" && (
          <div className="bg-[#16162a] border border-white/10 rounded-2xl p-4">
            <p className="text-sm font-medium text-white/70 mb-3">🎙️ صوت TTS (للمتصفح والفيديو)</p>
            <div className="flex flex-wrap gap-2">
              {ARABIC_VOICE_OPTIONS.map((v) => (
                <button key={v.key} onClick={() => selectVoice(v.key)} className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${selectedVoice === v.key ? "bg-purple-600 border-purple-500 text-white" : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10"}`}>
                  {v.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {(state === "idle" || state === "error") && (
          <div onDrop={onDrop} onDragOver={(e) => e.preventDefault()} onClick={() => fileRef.current?.click()} className="border-2 border-dashed border-purple-500/40 rounded-2xl p-16 text-center cursor-pointer hover:border-purple-400 hover:bg-purple-500/5 transition-all group">
            <div className="text-6xl mb-4 group-hover:scale-110 transition-transform">📚</div>
            <p className="text-white/80 text-lg font-medium mb-2">ارفع ملف PDF</p>
            <p className="text-white/40 text-sm">اسحب وأفلت أو اضغط للاختيار • عدد غير محدود من الصفحات</p>
            <p className="text-white/30 text-xs mt-1">الوضع: {mode === "page-by-page" ? "صفحة بصفحة مع TTS وفيديو عالي الجودة" : "ملخص شامل"} • اللغة: {language === "ar" ? "عربي" : "English"}</p>
            <input ref={fileRef} type="file" accept=".pdf" className="hidden" onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])} />
            {state === "error" && <p className="mt-4 text-red-400 text-sm bg-red-500/10 rounded-lg px-4 py-2 inline-block">⚠️ {error}</p>}
          </div>
        )}

        {state === "extracting" && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-10 text-center space-y-4">
            <div className="w-12 h-12 rounded-full border-4 border-purple-500 border-t-transparent animate-spin mx-auto" />
            <p className="text-white/80 font-medium">⚙️ جاري استخراج الصفحات بجودة عالية...</p>
            <div className="max-w-xs mx-auto bg-white/10 rounded-full h-2.5">
              <div className="bg-gradient-to-r from-purple-500 to-pink-500 h-2.5 rounded-full transition-all duration-300" style={{ width: `${extractProgress}%` }} />
            </div>
            <p className="text-white/40 text-sm">{extractProgress}%</p>
          </div>
        )}

        {state === "analyzing" && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-10 text-center space-y-4">
            <div className="w-12 h-12 rounded-full border-4 border-pink-500 border-t-transparent animate-spin mx-auto" />
            <p className="text-white/80 font-medium">🤖 Gemini يحلل الإطارات بترتيب دقيق...</p>
            {pageCount > 0 && (
              <div className="space-y-1">
                <p className="text-white/40 text-sm">{pageCount} صفحة • {Math.ceil(pageCount / 15)} دفعة</p>
                <p className="text-purple-300/70 text-xs">كل صفحة تُحلَّل منفردة لضمان دقة ترتيب الإطارات وقراءة النص</p>
                {pageCount > 9 && <p className="text-yellow-400/70 text-xs">يعمل {Math.min(3, pageCount)} محللين Gemini بالتوازي لتسريع العملية</p>}
              </div>
            )}
          </div>
        )}

        {state === "done" && mode === "page-by-page" && script && (
          <div className="space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <h2 className="text-lg font-bold text-purple-300">{script.title || "القصة"}</h2>
                <p className="text-white/40 text-xs">{pageCount} صفحة • الصفحة {currentPage + 1} من {script.script.length}</p>
              </div>
              <div className="flex gap-2 flex-wrap items-center">
                {!isAutoPlaying ? (
                  <button onClick={startAutoPlay} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-sm font-medium transition-all">
                    ▶️ تشغيل تلقائي
                  </button>
                ) : (
                  <button onClick={stopSpeech} className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-sm font-medium transition-all">
                    ⏹ إيقاف
                  </button>
                )}
                {!isAutoPlaying && (
                  <button
                    onClick={speaking
                      ? stopSpeech
                      : () => speakText(currentScriptPage?.narration ?? "", currentScriptPage?.duration ?? 5)
                    }
                    className={`flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium transition-all ${speaking ? "bg-pink-600 hover:bg-pink-700" : "bg-purple-600 hover:bg-purple-700"}`}
                  >
                    {speaking ? "⏹" : "🔊"} {speaking ? "إيقاف" : "قراءة الصفحة"}
                  </button>
                )}
                <button
                  onClick={downloadVideo}
                  disabled={videoLoading}
                  className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium transition-all"
                >
                  {videoLoading
                    ? <><div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" /> جاري الإنشاء...</>
                    : "🎬 تحميل فيديو HD"}
                </button>
                <button onClick={() => { setState("idle"); setScript(null); setAllThumbs([]); setAllImages([]); setAllVideoImages([]); stopSpeech(); }} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-all">
                  ملف جديد
                </button>
              </div>
            </div>

            {videoProgress && (
              <div className={`rounded-xl px-4 py-2.5 text-sm font-medium text-center ${videoProgress.startsWith("✅") ? "bg-green-500/20 text-green-300" : videoProgress.startsWith("❌") ? "bg-red-500/20 text-red-300" : "bg-blue-500/20 text-blue-300"}`}>
                {videoLoading && <span className="inline-block w-3 h-3 border-2 border-current border-t-transparent rounded-full animate-spin mr-2 align-middle" />}
                {videoProgress}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="relative rounded-2xl overflow-hidden bg-black border border-white/10 flex items-center justify-center min-h-[360px]">
                {currentThumb ? (
                  <img src={currentThumb} alt={`صفحة ${currentPage + 1}`} className="w-full h-auto max-h-[560px] object-contain" />
                ) : (
                  <div className="text-white/20 text-4xl">📄</div>
                )}
                {isAutoPlaying && (
                  <div className="absolute bottom-3 left-3 right-3 bg-black/75 rounded-xl px-3 py-2 flex items-center gap-2">
                    {speaking ? (
                      <>
                        <div className="flex gap-0.5 items-end">
                          {[0, 1, 2, 3].map((i) => (
                            <div key={i} className="w-1 bg-purple-400 rounded-full animate-bounce" style={{ height: `${8 + i * 4}px`, animationDelay: `${i * 0.12}s` }} />
                          ))}
                        </div>
                        <span className="text-xs text-white/80">جاري القراءة...</span>
                      </>
                    ) : (
                      <span className="text-xs text-white/50">⏳ انتظار الصفحة التالية...</span>
                    )}
                  </div>
                )}
              </div>

              <div className="rounded-2xl bg-gradient-to-br from-purple-900/30 to-pink-900/20 border border-purple-500/30 p-5 flex flex-col justify-between">
                <div>
                  <p className="text-xs text-purple-300 mb-2 font-medium">📄 صفحة {currentPage + 1} — تحليل الإطارات</p>
                  <p className="text-white/90 leading-relaxed text-base" dir={language === "ar" ? "rtl" : "ltr"}>
                    {currentScriptPage?.narration ?? ""}
                  </p>
                </div>
                <div className="flex items-center justify-between mt-4">
                  <button onClick={prevPage} disabled={currentPage === 0 || isAutoPlaying} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-30 text-sm transition-all">
                    ← السابق
                  </button>
                  <div className="flex items-center gap-1 flex-wrap justify-center">
                    {script.script.slice(Math.max(0, currentPage - 3), currentPage + 5).map((_, relIdx) => {
                      const absIdx = Math.max(0, currentPage - 3) + relIdx;
                      return (
                        <button key={absIdx} onClick={() => goToPage(absIdx)} className={`w-2 h-2 rounded-full transition-all ${absIdx === currentPage ? "bg-purple-400 scale-125" : "bg-white/20 hover:bg-white/40"}`} />
                      );
                    })}
                  </div>
                  <button onClick={nextPage} disabled={currentPage === script.script.length - 1 || isAutoPlaying} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-30 text-sm transition-all">
                    التالي →
                  </button>
                </div>
              </div>
            </div>

            {allThumbs.length > 1 && (
              <div>
                <p className="text-white/40 text-xs mb-2">جميع الصفحات ({allThumbs.length})</p>
                <div className="flex gap-2 overflow-x-auto pb-2 scrollbar-thin">
                  {allThumbs.map((t, i) => (
                    <button key={i} onClick={() => goToPage(i)} className={`flex-shrink-0 rounded-lg overflow-hidden border-2 transition-all ${i === currentPage ? "border-purple-400 scale-105 shadow-lg shadow-purple-500/30" : "border-white/10 hover:border-white/30"}`}>
                      <img src={t} alt={`Page ${i + 1}`} className="h-24 w-auto object-cover" />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {state === "done" && mode === "summary" && summary && (
          <div className="rounded-2xl bg-gradient-to-br from-purple-900/30 to-pink-900/20 border border-purple-500/30 p-6 space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h2 className="text-lg font-bold text-purple-300">ملخص القصة</h2>
              <div className="flex gap-2">
                <button onClick={speaking ? stopSpeech : () => speakText(summary, Math.ceil(summary.length / 3))} className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${speaking ? "bg-pink-600 hover:bg-pink-700" : "bg-purple-600 hover:bg-purple-700"}`}>
                  {speaking ? "⏹ إيقاف" : "🔊 اقرأ بصوت"}
                </button>
                <button onClick={() => { setState("idle"); setSummary(""); setAllThumbs([]); setAllImages([]); setAllVideoImages([]); stopSpeech(); }} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-all">
                  ملف جديد
                </button>
              </div>
            </div>
            <p className="text-white/90 leading-relaxed text-base" dir={language === "ar" ? "rtl" : "ltr"}>{summary}</p>
            <p className="text-white/30 text-xs">{pageCount} صفحة تم تحليلها</p>
            {allThumbs.length > 0 && (
              <div className="flex gap-2 overflow-x-auto pb-1 pt-2">
                {allThumbs.slice(0, 12).map((t, i) => (
                  <img key={i} src={t} alt={`Page ${i + 1}`} className="h-24 w-auto rounded-lg border border-white/10 flex-shrink-0 object-cover" />
                ))}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
