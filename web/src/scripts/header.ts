/** The three menus in the header: they open on hover for a mouse, and on click or Enter for everyone. */
export function startHeader(): void {
  const top = document.querySelector<HTMLElement>(".top");
  if (!top) return;

  const stuck = () => top.toggleAttribute("data-stuck", scrollY > 8);
  stuck();
  addEventListener("scroll", stuck, { passive: true });

  const menus = [...top.querySelectorAll<HTMLDetailsElement>(".drop, .menu")];
  const close = (except?: Node | null) => {
    for (const m of menus) if (!except || !m.contains(except)) m.open = false;
  };

  for (const drop of top.querySelectorAll<HTMLDetailsElement>(".drop")) {
    let leaving = 0;
    let hovered = false;
    drop.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(leaving);
      if (drop.open) return;
      close();
      drop.open = hovered = true;
    });
    drop.addEventListener("pointerleave", (e) => {
      if (e.pointerType !== "mouse") return;
      leaving = window.setTimeout(() => (drop.open = false), 180);
    });
    drop.querySelector("summary")?.addEventListener("click", (e) => {
      // The pointer has just opened it: the click that follows means "open", not "close".
      if (hovered && drop.open && e.detail > 0) e.preventDefault();
      hovered = false;
    });
    drop.addEventListener("toggle", () => {
      if (!drop.open) hovered = false;
    });
  }

  document.addEventListener("pointerdown", (e) => close(e.target as Node));
  top.addEventListener("focusout", (e) => {
    if (e.relatedTarget) close(e.relatedTarget as Node);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const open = menus.find((m) => m.open);
    if (!open) return;
    if (open.contains(document.activeElement)) open.querySelector("summary")?.focus();
    close();
  });
}
