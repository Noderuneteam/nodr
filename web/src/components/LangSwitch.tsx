import type { Lang } from "../lib/lang";

export default function LangSwitch({ lang, set }: { lang: Lang; set: (l: Lang) => void }) {
  return (
    <div className="switch" role="group" aria-label="Language of the answer">
      {(["en", "id"] as const).map((l) => (
        <button type="button" key={l} lang={l} aria-pressed={lang === l} onClick={() => set(l)}>
          {l === "en" ? "Answer in English" : "Jawab dalam Bahasa Indonesia"}
        </button>
      ))}
    </div>
  );
}
