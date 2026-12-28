import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type CompactSelectOption = { value: string; label: string; group?: string };

type Props = {
  value: string;
  options: CompactSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  title?: string;
  className?: string;
};

type MenuPos = { top?: number; bottom?: number; left: number; width: number; maxHeight: number };

export default function CompactSelect({ value, options, onChange, ariaLabel, title, className }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selected = options.find((o) => o.value === value);
  // Keep same-group options contiguous (and local agents first) even when the
  // source list interleaves local and federation-device agents.
  const sortedOptions = useMemo<CompactSelectOption[]>(() => {
    if (!options.some((o) => o.group)) return options;
    const local = options.filter((o) => o.group === "本机");
    const ungrouped = options.filter((o) => !o.group);
    const grouped = options
      .map((o, index) => ({ o, index }))
      .filter(({ o }) => !!o.group && o.group !== "本机")
      .sort((a, b) => String(a.o.group || "").localeCompare(String(b.o.group || "")) || a.index - b.index)
      .map(({ o }) => o);
    return [...local, ...grouped, ...ungrouped];
  }, [options]);

  const place = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(rect.width, 132), vw - 16, 220);
    const left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8));
    const below = vh - rect.bottom - 8;
    const above = rect.top - 8;
    const openUp = below < 150 && above > below;
    const maxHeight = Math.max(96, Math.min(240, Math.floor((openUp ? above : below) - 2)));
    setPos(
      openUp
        ? { bottom: vh - rect.top + 4, left, width, maxHeight }
        : { top: rect.bottom + 4, left, width, maxHeight },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const close = () => setOpen(false);
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (target && menuRef.current?.contains(target)) return; // keep menu open while scrolling its own options
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  return (
    <div className={`compact-select${className ? ` ${className}` : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        className="compact-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="compact-select-label">{selected?.label ?? ""}</span>
        <span className="compact-select-caret" aria-hidden="true">▾</span>
      </button>
      {open && pos
        ? createPortal(
            <div
              ref={menuRef}
              className="compact-select-menu"
              role="listbox"
              aria-label={ariaLabel}
              style={{
                left: pos.left,
                top: pos.top,
                bottom: pos.bottom,
                width: pos.width,
                maxHeight: pos.maxHeight,
              }}
            >
              {sortedOptions.map((o: CompactSelectOption, idx: number) => {
                const prev = sortedOptions[idx - 1];
                const showGroup = !!o.group && o.group !== prev?.group;
                return (
                  <Fragment key={`${o.group || ""}:${o.value}`}>
                    {showGroup && <div className="compact-select-group">{o.group}</div>}
                    <button
                      type="button"
                      role="option"
                      aria-selected={o.value === value}
                      className={`compact-select-option${o.value === value ? " selected" : ""}`}
                      onClick={() => {
                        setOpen(false);
                        if (o.value !== value) onChange(o.value);
                      }}
                    >
                      <span className="compact-select-option-label">{o.label}</span>
                      {o.value === value && <span className="compact-select-check" aria-hidden="true">✓</span>}
                    </button>
                  </Fragment>
                );
              })}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
