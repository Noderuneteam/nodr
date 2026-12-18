import { useEffect, useState } from "react";

export type Lang = "en" | "id";
const KEY = "answer-language";

/** Which language the AI answers in. Starts with the browser's, then remembers the choice. */
export function useLang(): [Lang, (l: Lang) => void] {
  const [lang, set] = useState<Lang>("en");
  useEffect(() => {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(KEY);
    } catch {
      /* private window */
    }
    set((saved ?? navigator.language.slice(0, 2)) === "id" ? "id" : "en");
  }, []);
  return [
    lang,
    (l) => {
      set(l);
      try {
        localStorage.setItem(KEY, l);
      } catch {
        /* the choice lasts for this page */
      }
    },
  ];
}
