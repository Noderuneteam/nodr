import { installed, watchInstalled, type Installed } from "./installed";

/** The list of wallets. It is part of every page, so it opens the moment it is asked for. */
export interface Picker {
  open(): void;
  close(): void;
  /** One line under the list: what to do now, or what went wrong. "busy" holds the list still. */
  say(text: string, busy?: boolean): void;
}

export function startPicker(on: {
  pick: (w: Installed) => void;
  phone: (id: string) => void;
  opened: () => void;
  closed: () => void;
}): Picker | null {
  const box = document.querySelector<HTMLDialogElement>("#wallet-picker");
  if (!box) return null;
  const part = <T extends HTMLElement>(name: string) => box.querySelector<T>(`[data-pick="${name}"]`)!;
  const [mine, list, says] = [part("mine"), part("installed"), part("says")];
  const apps = [...box.querySelectorAll<HTMLButtonElement>("[data-app]")];

  let held = false;
  const draw = () => {
    const wallets = installed();
    mine.hidden = wallets.length === 0;
    list.replaceChildren(
      ...wallets.map((w) => {
        const b = Object.assign(document.createElement("button"), { type: "button" });
        const face = document.createElement(w.icon ? "img" : "i");
        if (w.icon) Object.assign(face, { src: w.icon, alt: "", width: 32, height: 32 });
        b.append(face, w.name);
        b.setAttribute("aria-disabled", String(held));
        b.addEventListener("click", () => !held && on.pick(w));
        const li = document.createElement("li");
        li.append(b);
        return li;
      }),
    );
    // One that is installed needs no second line for the phone.
    for (const a of apps) a.parentElement!.hidden = wallets.some((w) => w.id === a.dataset["rdns"]);
  };
  watchInstalled(() => box.open && !held && draw());
  for (const a of apps) a.addEventListener("click", () => !held && on.phone(a.dataset["app"]!));
  part("close").addEventListener("click", () => box.close());
  // A press on the dark area around the box closes it too.
  box.addEventListener("click", (e) => e.target === box && box.close());
  box.addEventListener("close", on.closed);

  const say = (text: string, busy = false) => {
    says.textContent = text;
    held = busy;
    box.dataset["busy"] = String(busy);
    box.querySelectorAll("li button").forEach((b) => b.setAttribute("aria-disabled", String(busy)));
  };
  const fill = () => {
    say("");
    watchInstalled();
    draw();
    on.opened();
  };
  // The button opens the list by itself while this script is still on its way.
  if (box.open) fill();
  return {
    open() {
      fill();
      if (!box.open) box.showModal();
    },
    close: () => box.open && box.close(),
    say,
  };
}
