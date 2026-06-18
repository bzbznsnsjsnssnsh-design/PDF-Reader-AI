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

interface ScriptPage {
  page: number;
  narration: string;
  duration: number;
}

interface MangaScript {
  title: string;
  script: ScriptPage[];
}

type State = "idle" | "extracting" | "analyzing" | "done" | "error";
type Mode = "summary" | "page-by-page";

const ARABIC_VOICE_PRIORITIES = [
  "Microsoft Hoda",
  "Microsoft Naayf",
  "Microsoft Zariyah",
  "Microsoft Tamar",
  "Microsoft Salma",
  "Microsoft Maged",
  "Arabic",
  "ar-SA",
  "ar-EG",
  "ar",
];

function getArabicVoices(): SpeechSynthesisVoice[] {
  const all = window.speechSynthesis.getVoices();
  return all.filter((v) => v.lang.startsWith("ar") || v.name.toLowerCase().includes("arab"));
}

function getMicrosoftArabicVoices(): SpeechSynthesisVoice[] {
  return getArabicVoices().filter((v) => v.name.startsWith("Microsoft"));
}

function getAllArabicVoicesOrdered(): SpeechSynthesisVoice[] {
  const ms = getMicrosoftArabicVoices();
  const others = getArabicVoices().filter((v) => !v.name.startsWith("Microsoft"));
  return [...ms, ...others];
}

function getDefaultArabicVoice(): SpeechSynthesisVoice | null {
  const voices = getAllArabicVoicesOrdered();
  if (voices.length === 0) return null;
  for (const priority of ARABIC_VOICE_PRIORITIES) {
    const found = voices.find((v) => v.name.includes(priority) || v.lang.includes(priority));
    if (found) return found;
  }
  return voices[0];
}

export default function MangaReader() {
  const [state, setState] = useState<State>("idle");
  const [mode, setMode] = useState<Mode>("page-by-page");
  const [summary, setSummary] = useState("");
  const [script, setScript] = useState<MangaScript | null>(null);
  const [currentPage, setCurrentPage] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [thumbnails, setThumbnails] = useState<string[]>([]);
  const [allThumbs, setAllThumbs] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [language, setLanguage] = useState<"en" | "ar">("ar");
  const [speaking, setSpeaking] = useState(false);
  const [isAutoPlaying, setIsAutoPlaying] = useState(false);
  const [showCookiePanel, setShowCookiePanel] = useState(false);
  const [cookieText, setCookieText] = useState("");
  const [psid, setPsid] = useState(() => localStorage.getItem(LS_PSID) ?? "");
  const [psidts, setPsidts] = useState(() => localStorage.getItem(LS_PSIDTS) ?? "");
  const [cookieSaved, setCookieSaved] = useState(false);
  const [serverHasCookies, setServerHasCookies] = useState<boolean | null>(null);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceName, setSelectedVoiceName] = useState(() => localStorage.getItem(LS_VOICE) ?? "");
  const [extractProgress, setExtractProgress] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const autoPlayRef = useRef(false);
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);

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

  useEffect(() => {
    const loadVoices = () => {
      const arabic = getAllArabicVoicesOrdered();
      setAvailableVoices(arabic);
      if (!selectedVoiceName && arabic.length > 0) {
        const def = getDefaultArabicVoice();
        if (def) setSelectedVoiceName(def.name);
      }
    };
    loadVoices();
    window.speechSynthesis.onvoiceschanged = loadVoices;
    setTimeout(loadVoices, 500);
    setTimeout(loadVoices, 1500);
    return () => { window.speechSynthesis.onvoiceschanged = null; };
  }, []);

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
    setTimeout(() => { setCookieSaved(false); setShowCookiePanel(false); }, 1500);
  };

  const deleteCookies = () => {
    localStorage.removeItem(LS_PSID);
    localStorage.removeItem(LS_PSIDTS);
    setPsid(""); setPsidts(""); setCookieText(""); setCookieSaved(false);
  };

  const selectVoice = (name: string) => {
    setSelectedVoiceName(name);
    localStorage.setItem(LS_VOICE, name);
  };

  const getVoice = (): SpeechSynthesisVoice | null => {
    const all = window.speechSynthesis.getVoices();
    return all.find((v) => v.name === selectedVoiceName) ?? getDefaultArabicVoice();
  };

  const extractPages = async (file: File): Promise<{ images: string[]; thumbs: string[] }> => {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    const total = pdf.numPages;
    const images: string[] = [];
    const thumbs: string[] = [];
    for (let i = 1; i <= total; i++) {
      setExtractProgress(Math.round((i / total) * 100));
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
      thumbs.push(dataUrl);
    }
    return { images, thumbs };
  };

  const stopSpeech = () => {
    autoPlayRef.current = false;
    setIsAutoPlaying(false);
    window.speechSynthesis.cancel();
    setSpeaking(false);
    utteranceRef.current = null;
  };

  const speakText = (text: string, lang: string): Promise<void> => {
    return new Promise((resolve) => {
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      utt.lang = lang;
      utt.rate = 0.88;
      utt.pitch = 1.0;
      if (lang.startsWith("ar")) {
        const voice = getVoice();
        if (voice) utt.voice = voice;
      }
      utteranceRef.current = utt;
      utt.onend = () => { setSpeaking(false); resolve(); };
      utt.onerror = () => { setSpeaking(false); resolve(); };
      setSpeaking(true);
      window.speechSynthesis.speak(utt);

      const keepAlive = setInterval(() => {
        if (!window.speechSynthesis.speaking) { clearInterval(keepAlive); return; }
        window.speechSynthesis.pause();
        window.speechSynthesis.resume();
      }, 10000);
      utt.onend = () => { clearInterval(keepAlive); setSpeaking(false); resolve(); };
      utt.onerror = () => { clearInterval(keepAlive); setSpeaking(false); resolve(); };
    });
  };

  const handleFile = useCallback(async (file: File) => {
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      setError("الرجاء رفع ملف PDF فقط"); setState("error"); return;
    }
    setSummary(""); setError(""); setThumbnails([]); setAllThumbs([]);
    setScript(null); setCurrentPage(0); setExtractProgress(0);
    stopSpeech();
    try {
      setState("extracting");
      const { images, thumbs } = await extractPages(file);
      setPageCount(images.length);
      setAllThumbs(thumbs);
      setThumbnails(thumbs.slice(0, 8));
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
        setState("done");
      } else {
        const res = await fetch(`${API}/manga/analyze`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ images, language, psid, psidts }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Analysis failed");
        setSummary(data.summary);
        setState("done");
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "حدث خطأ غير متوقع");
      setState("error");
    }
  }, [language, psid, psidts, mode]);

  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file) handleFile(file);
  }, [handleFile]);

  const speakCurrentPage = async () => {
    if (!script || currentPage >= script.script.length) return;
    const narration = script.script[currentPage]?.narration ?? "";
    const lang = language === "ar" ? "ar-SA" : "en-US";
    await speakText(narration, lang);
  };

  const startAutoPlay = async () => {
    if (!script) return;
    autoPlayRef.current = true;
    setIsAutoPlaying(true);
    for (let i = currentPage; i < script.script.length; i++) {
      if (!autoPlayRef.current) break;
      setCurrentPage(i);
      const narration = script.script[i]?.narration ?? "";
      const lang = language === "ar" ? "ar-SA" : "en-US";
      await speakText(narration, lang);
      if (!autoPlayRef.current) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    autoPlayRef.current = false;
    setIsAutoPlaying(false);
  };

  const goToPage = (idx: number) => {
    stopSpeech();
    setCurrentPage(idx);
  };

  const nextPage = () => {
    stopSpeech();
    setCurrentPage((p) => Math.min(p + 1, (script?.script.length ?? 1) - 1));
  };

  const prevPage = () => {
    stopSpeech();
    setCurrentPage((p) => Math.max(p - 1, 0));
  };

  const speakSummary = () => {
    if (speaking) { stopSpeech(); return; }
    const lang = language === "ar" ? "ar-SA" : "en-US";
    speakText(summary, lang);
  };

  const statusLabel = psid ? "✅ كوكيز محفوظة (متصفح)" : serverHasCookies ? "✅ كوكيز جاهزة (server)" : serverHasCookies === false ? "⚠️ أضف كوكيز" : "…";
  const statusClass = cookiesReady ? "border-green-500/30 text-green-400 bg-green-500/10 hover:bg-green-500/20" : "border-yellow-500/30 text-yellow-400 bg-yellow-500/10 hover:bg-yellow-500/20";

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
          <button
            onClick={() => setShowCookiePanel(true)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${statusClass}`}
          >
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
            {serverHasCookies && <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-sm text-green-300">✅ الـ server عنده كوكيز جاهزة — يمكنك رفع الملف مباشرة.</div>}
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
              {cookieText && (() => { const ex = parseCookies(cookieText); return (<div className="mt-2 text-xs space-y-1"><div className={ex.psid ? "text-green-400" : "text-red-400"}>{ex.psid ? "✅" : "❌"} __Secure-1PSID: {ex.psid ? ex.psid.slice(0, 24) + "…" : "لم يُعثر"}</div></div>); })()}
            </div>
            {psid && <div className="bg-green-500/10 border border-green-500/20 rounded-xl p-3 text-xs text-green-300"><p className="font-medium mb-1">محفوظ في المتصفح:</p><p className="font-mono">{psid.slice(0, 30)}…</p></div>}
            <div className="flex gap-3">
              <button onClick={saveCookies} disabled={!cookieText.trim()} className="flex-1 py-2.5 rounded-xl bg-purple-600 hover:bg-purple-700 disabled:opacity-40 font-medium text-sm">{cookieSaved ? "✅ تم الحفظ!" : "💾 استخراج وحفظ"}</button>
              {psid && <button onClick={deleteCookies} className="px-4 py-2.5 rounded-xl bg-red-500/20 hover:bg-red-500/30 text-red-400 text-sm border border-red-500/20">🗑️ حذف</button>}
            </div>
          </div>
        </div>
      )}

      <main className="max-w-4xl mx-auto px-4 py-6 space-y-6">

        {language === "ar" && state !== "extracting" && state !== "analyzing" && (
          <div className="bg-[#16162a] border border-white/10 rounded-2xl p-4">
            <div className="flex items-center justify-between mb-3">
              <p className="text-sm font-medium text-white/70">🎙️ صوت TTS العربي</p>
              {availableVoices.length === 0 && <p className="text-xs text-yellow-400">لا توجد أصوات عربية مثبتة على هذا الجهاز</p>}
            </div>
            {availableVoices.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {availableVoices.map((v) => (
                  <button
                    key={v.name}
                    onClick={() => selectVoice(v.name)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${selectedVoiceName === v.name ? "bg-purple-600 border-purple-500 text-white" : "bg-white/5 border-white/10 text-white/70 hover:bg-white/10"}`}
                  >
                    {v.name.startsWith("Microsoft") ? "🪟 " : ""}{v.name.replace("Microsoft ", "").replace(" Desktop", "")}
                    <span className="ml-1 opacity-50 text-[10px]">({v.lang})</span>
                  </button>
                ))}
              </div>
            )}
            {availableVoices.length === 0 && (
              <p className="text-xs text-white/40 mt-1">
                لتفعيل أصوات Microsoft العربية: Windows → الإعدادات → الوقت واللغة → الكلام → إضافة لغة عربية
              </p>
            )}
          </div>
        )}

        {(state === "idle" || state === "error") && (
          <div onDrop={onDrop} onDragOver={(e) => e.preventDefault()} onClick={() => fileRef.current?.click()} className="border-2 border-dashed border-purple-500/40 rounded-2xl p-16 text-center cursor-pointer hover:border-purple-400 hover:bg-purple-500/5 transition-all group">
            <div className="text-6xl mb-4 group-hover:scale-110 transition-transform">📚</div>
            <p className="text-white/80 text-lg font-medium mb-2">ارفع ملف PDF</p>
            <p className="text-white/40 text-sm">اسحب وأفلت أو اضغط للاختيار • عدد غير محدود من الصفحات</p>
            <p className="text-white/30 text-xs mt-1">الوضع الحالي: {mode === "page-by-page" ? "صفحة بصفحة مع TTS" : "ملخص شامل"}</p>
            <input ref={fileRef} type="file" accept=".pdf" className="hidden" onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])} />
            {state === "error" && <p className="mt-4 text-red-400 text-sm bg-red-500/10 rounded-lg px-4 py-2">⚠️ {error}</p>}
          </div>
        )}

        {state === "extracting" && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-10 text-center space-y-4">
            <div className="w-12 h-12 rounded-full border-4 border-purple-500 border-t-transparent animate-spin mx-auto" />
            <p className="text-white/80 font-medium">⚙️ جاري استخراج الصفحات...</p>
            <div className="max-w-xs mx-auto bg-white/10 rounded-full h-2">
              <div className="bg-purple-500 h-2 rounded-full transition-all" style={{ width: `${extractProgress}%` }} />
            </div>
            <p className="text-white/40 text-sm">{extractProgress}%</p>
          </div>
        )}

        {state === "analyzing" && (
          <div className="rounded-2xl bg-white/5 border border-white/10 p-10 text-center space-y-4">
            <div className="w-12 h-12 rounded-full border-4 border-pink-500 border-t-transparent animate-spin mx-auto" />
            <p className="text-white/80 font-medium">🤖 Gemini يحلل ويكتب السكريبت...</p>
            {pageCount > 0 && <p className="text-white/40 text-sm">{pageCount} صفحة</p>}
          </div>
        )}

        {state === "done" && mode === "page-by-page" && script && (
          <div className="space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <h2 className="text-lg font-bold text-purple-300">{script.title || "القصة"}</h2>
                <p className="text-white/40 text-xs">{pageCount} صفحة • الصفحة {currentPage + 1} من {script.script.length}</p>
              </div>
              <div className="flex gap-2 flex-wrap">
                {!isAutoPlaying ? (
                  <button onClick={startAutoPlay} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-green-600 hover:bg-green-700 text-sm font-medium transition-all">
                    ▶️ تشغيل تلقائي
                  </button>
                ) : (
                  <button onClick={stopSpeech} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 text-sm font-medium transition-all">
                    ⏹ إيقاف
                  </button>
                )}
                {!isAutoPlaying && (
                  <button onClick={speaking ? stopSpeech : speakCurrentPage} className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${speaking ? "bg-pink-600 hover:bg-pink-700" : "bg-purple-600 hover:bg-purple-700"}`}>
                    {speaking ? "⏹ إيقاف" : "🔊 قراءة الصفحة"}
                  </button>
                )}
                <button onClick={() => { setState("idle"); setScript(null); setAllThumbs([]); stopSpeech(); }} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-all">
                  ملف جديد
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="relative rounded-2xl overflow-hidden bg-black border border-white/10 flex items-center justify-center min-h-[300px]">
                {currentThumb ? (
                  <img src={currentThumb} alt={`صفحة ${currentPage + 1}`} className="w-full h-auto max-h-[500px] object-contain" />
                ) : (
                  <div className="text-white/20 text-4xl">📄</div>
                )}
                {isAutoPlaying && speaking && (
                  <div className="absolute bottom-3 left-3 right-3 bg-black/70 rounded-xl px-3 py-2 flex items-center gap-2">
                    <div className="flex gap-0.5">
                      {[0,1,2].map(i => <div key={i} className="w-1 bg-purple-400 rounded-full animate-bounce" style={{height: '16px', animationDelay: `${i * 0.15}s`}} />)}
                    </div>
                    <span className="text-xs text-white/80">جاري القراءة...</span>
                  </div>
                )}
              </div>

              <div className="rounded-2xl bg-gradient-to-br from-purple-900/30 to-pink-900/20 border border-purple-500/30 p-5 flex flex-col justify-between">
                <div>
                  <p className="text-xs text-purple-300 mb-2 font-medium">صفحة {currentPage + 1}</p>
                  <p className="text-white/90 leading-relaxed text-base" dir={language === "ar" ? "rtl" : "ltr"}>
                    {currentScriptPage?.narration ?? ""}
                  </p>
                </div>
                <div className="flex items-center justify-between mt-4">
                  <button onClick={prevPage} disabled={currentPage === 0 || isAutoPlaying} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 disabled:opacity-30 text-sm transition-all">
                    ← السابق
                  </button>
                  <div className="flex items-center gap-1">
                    {script.script.slice(Math.max(0, currentPage - 2), currentPage + 3).map((_, relIdx) => {
                      const absIdx = Math.max(0, currentPage - 2) + relIdx;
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
                <div className="flex gap-2 overflow-x-auto pb-2">
                  {allThumbs.map((t, i) => (
                    <button key={i} onClick={() => goToPage(i)} className={`flex-shrink-0 rounded-lg overflow-hidden border-2 transition-all ${i === currentPage ? "border-purple-400 scale-105" : "border-white/10 hover:border-white/30"}`}>
                      <img src={t} alt={`Page ${i + 1}`} className="h-20 w-auto object-cover" />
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
                <button onClick={speakSummary} className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all ${speaking ? "bg-pink-600 hover:bg-pink-700" : "bg-purple-600 hover:bg-purple-700"}`}>
                  {speaking ? "⏹ إيقاف" : "🔊 اقرأ بصوت"}
                </button>
                <button onClick={() => { setState("idle"); setSummary(""); setThumbnails([]); stopSpeech(); }} className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm transition-all">
                  ملف جديد
                </button>
              </div>
            </div>
            <p className="text-white/90 leading-relaxed text-base" dir={language === "ar" ? "rtl" : "ltr"}>{summary}</p>
            <p className="text-white/30 text-xs">{pageCount} صفحة تم تحليلها</p>
            {thumbnails.length > 0 && (
              <div className="flex gap-2 overflow-x-auto pb-1 pt-2">
                {thumbnails.map((t, i) => (
                  <img key={i} src={t} alt={`Page ${i + 1}`} className="h-20 w-auto rounded-lg border border-white/10 flex-shrink-0 object-cover" />
                ))}
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
