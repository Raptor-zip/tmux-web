import type { Terminal } from '@xterm/xterm';

// SGR mouse reports use one-based cell coordinates. tmux handles the selection
// so its anchor stays in pane history as the viewport scrolls.
export function bindHistorySelection(term: Terminal, getSend: () => ((data: string) => void) | null) {
  const element = term.element!;
  const screen = element.querySelector('.xterm-screen')!;
  const doc = element.ownerDocument;
  const view = doc.defaultView!;
  const cell = (event: MouseEvent, bounds: DOMRect) => {
    const col = Math.floor((event.clientX - bounds.left) * term.cols / bounds.width) + 1;
    const row = Math.floor((event.clientY - bounds.top) * term.rows / bounds.height) + 1;
    return `${Math.max(1, Math.min(term.cols, col))};${Math.max(1, Math.min(term.rows, row))}`;
  };

  let finish: (() => void) | null = null;
  const start = (event: MouseEvent) => {
    if (!event.shiftKey || event.button !== 0 || term.modes.mouseTrackingMode === 'none') return;
    const bounds = screen.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX >= bounds.right ||
        event.clientY < bounds.top || event.clientY >= bounds.bottom) return;
    const send = getSend();
    if (!send) return;
    finish?.();
    event.preventDefault();
    event.stopPropagation();
    term.focus();
    term.clearSelection();

    const anchor = cell(event, bounds);
    let last = anchor;
    let dragging = false;
    let wheelPixels = 0;
    let edgeDirection = 0;
    let edgeTimer: number | undefined;
    // Target the originating pane even if the pointer is over another pane or
    // the tmux status bar. The copy-mode cursor remains the selection endpoint.
    const scroll = (direction: number) => {
      // Shift+wheel-down can jump to the latest screen without exiting copy-mode.
      // Reapply the pointer position because that jump moves the copy-mode cursor.
      send(direction < 0 ? `\x1b[<64;${anchor}M` : `\x1b[<69;${anchor}M\x1b[<36;${last}M`);
    };
    const move = (e: MouseEvent) => {
      if (!(e.buttons & 1)) { end(); return; }
      e.stopPropagation();
      const rect = screen.getBoundingClientRect();
      const next = cell(e, rect);
      edgeDirection = e.clientY < rect.top ? -1 : e.clientY >= rect.bottom ? 1 : 0;
      if (next !== last || (!dragging && edgeDirection)) {
        // Keep Shift in the report even if the modifier is released mid-drag.
        if (!dragging) send(`\x1b[<4;${anchor}M`);
        send(`\x1b[<36;${next}M`);
        dragging = true;
        last = next;
      }
      if (dragging && edgeDirection) {
        edgeTimer ??= view.setInterval(() => scroll(edgeDirection), 100);
      } else {
        view.clearInterval(edgeTimer);
        edgeTimer = undefined;
      }
    };
    const wheel = (e: WheelEvent) => {
      if (!dragging || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      // Some browsers turn vertical Shift+wheel into a horizontal delta.
      const delta = e.deltaY || e.deltaX;
      const rowHeight = screen.getBoundingClientRect().height / term.rows;
      wheelPixels += e.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? delta : Math.sign(delta) * rowHeight;
      if (Math.abs(wheelPixels) < rowHeight) return;
      scroll(wheelPixels);
      wheelPixels = 0;
    };
    const release = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      end();
    };
    const end = () => {
      doc.removeEventListener('mousemove', move, true);
      doc.removeEventListener('mouseup', release, true);
      doc.removeEventListener('wheel', wheel, true);
      view.removeEventListener('blur', end);
      view.clearInterval(edgeTimer);
      finish = null;
      if (dragging) send(`\x1b[<4;${last}m`);
    };
    finish = end;
    doc.addEventListener('mousemove', move, true);
    doc.addEventListener('mouseup', release, true);
    doc.addEventListener('wheel', wheel, { capture: true, passive: false });
    view.addEventListener('blur', end);
  };
  element.addEventListener('mousedown', start, true);
  return () => {
    finish?.();
    element.removeEventListener('mousedown', start, true);
  };
}
