import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MoreVertical } from 'lucide-react';

/**
 * Three-dot (⋮) action menu. The menu is positioned `fixed` next to its button so a scrolling table
 * never clips it; it opens upwards near the bottom of the screen. Closes on outside click/tap,
 * Escape, scroll and resize. Keyboard: Enter/Space opens, Arrow keys move, Escape closes.
 * items: [{ label, icon: Icon, onSelect, danger?, disabled? }]
 */
export default function ActionMenu({ items, label = 'Actions' }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const button = useRef(null);
  const menu = useRef(null);

  const close = useCallback((focusButton = false) => {
    setOpen(false);
    if (focusButton) button.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!open || !button.current) return;
    const r = button.current.getBoundingClientRect();
    const height = menu.current?.offsetHeight ?? 96;
    const below = window.innerHeight - r.bottom;
    setPos({
      right: Math.max(8, window.innerWidth - r.right),
      ...(below < height + 12 && r.top > height + 12 ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
    });
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (!menu.current?.contains(e.target) && !button.current?.contains(e.target)) close();
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close(true);
      }
    };
    const onMove = () => close();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    const t = setTimeout(() => menu.current?.querySelector('button:not([disabled])')?.focus(), 0);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
      clearTimeout(t);
    };
  }, [open, close]);

  const onMenuKey = (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const buttons = [...(menu.current?.querySelectorAll('button:not([disabled])') ?? [])];
    const i = buttons.indexOf(document.activeElement);
    buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className="btn-ghost min-h-[2.5rem] min-w-[2.5rem] justify-center px-2 py-1 text-slate-500 hover:text-slate-800 sm:min-h-0 sm:min-w-0"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        onClick={() => setOpen((o) => !o)}
      >
        <MoreVertical className="h-4 w-4" />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          onKeyDown={onMenuKey}
          style={{ position: 'fixed', zIndex: 40, ...(pos || { visibility: 'hidden' }) }}
          className="min-w-[10rem] overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-left shadow-lg"
        >
          {items.map(({ label: text, icon: Icon, onSelect, danger, disabled }) => (
            <button
              key={text}
              type="button"
              role="menuitem"
              disabled={disabled}
              onClick={() => {
                close();
                onSelect();
              }}
              className={`flex w-full items-center gap-2 px-3 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50 ${
                danger ? 'text-red-700 hover:bg-red-50 focus:bg-red-50' : 'text-slate-700 hover:bg-slate-50 focus:bg-slate-50'
              } focus:outline-none`}
            >
              {Icon && <Icon className="h-4 w-4" />} {text}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
