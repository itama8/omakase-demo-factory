// Bring an element into view the way a reader scrolls: only when it is not
// already comfortably on screen, only as far as needed, and with an eased
// glide instead of a jump. An instant scroll reads as a cut in the film.

/**
 * How far a scroller must move so `item` (top/bottom, in px) sits inside
 * `view` with `margin` to spare. 0 when it already does. An item taller than
 * the view is brought to its top edge.
 */
export function scrollDelta(item, view, margin = 48) {
  const top = view.top + margin, bottom = view.bottom - margin;
  if (item.top >= top && item.bottom <= bottom) return 0;
  if (item.bottom - item.top > bottom - top) return item.top - top;
  if (item.top < top) return item.top - top;
  return item.bottom - bottom;
}

/** How long a glide over `distance` px takes, in ms: short hops are quick, long ones never drag. */
export const glideMs = (distance) => Math.round(Math.min(900, Math.max(380, 260 + Math.abs(distance) * 0.55)));

/** easeInOutCubic: the glide starts and settles gently. */
export const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

/**
 * A renderer expression that reveals the first match for `selector` and
 * resolves to the total distance scrolled, in px. `animate: false` scrolls in
 * one step (a check has no camera); a filmed take glides. The margin defaults
 * to 15% of the scroller's height, so a target hugging an edge is lifted
 * inside what a zoomed camera shows, and the drawn pointer is not clipped.
 */
export function revealScript(selector, { margin, animate = true } = {}) {
  return `(async () => {
    const scrollDelta = ${scrollDelta.toString()};
    const glideMs = ${glideMs.toString()};
    const ease = ${ease.toString()};
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return 0;
    // Every scroller around the element, innermost first.
    const scrollers = [];
    for (let node = el.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) scrollers.push(node);
    }
    const root = document.scrollingElement;
    if (root && root.scrollHeight > innerHeight + 1 && !scrollers.includes(root)) scrollers.push(root);
    let moved = 0;
    for (const scroller of scrollers) {
      const box = scroller === root ? { top: 0, bottom: innerHeight } : scroller.getBoundingClientRect();
      const view = { top: Math.max(0, box.top), bottom: Math.min(innerHeight, box.bottom) };
      const r = el.getBoundingClientRect();
      const want = ${margin === undefined ? "0.15 * (view.bottom - view.top)" : Number(margin)};
      const margin = Math.min(want, Math.max(0, (view.bottom - view.top - r.height) / 2));
      const wanted = scrollDelta({ top: r.top, bottom: r.bottom }, view, margin);
      const from = scroller.scrollTop;
      const to = Math.max(0, Math.min(scroller.scrollHeight - scroller.clientHeight, from + wanted));
      if (Math.abs(to - from) < 1) continue;
      moved += Math.abs(to - from);
      if (!${animate}) { scroller.scrollTop = to; continue; }
      const ms = glideMs(to - from);
      await new Promise((done) => {
        const start = performance.now();
        const step = (now) => {
          const t = Math.min(1, (now - start) / ms);
          scroller.scrollTop = from + (to - from) * ease(t);
          if (t < 1) requestAnimationFrame(step); else done();
        };
        requestAnimationFrame(step);
      });
    }
    return Math.round(moved);
  })()`;
}

/**
 * A renderer expression for a point inside the first match for `selector`
 * that really hits it, without scrolling. { state: "hit", x, y } or a reason.
 */
export function pointScript(selector, inset = 8) {
  return `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { state: "missing" };
    const r = Array.from(el.getClientRects()).find((rect) => rect.width > 0 && rect.height > 0);
    if (!r) return { state: "no visible box" };
    const x = Math.round(r.left + Math.min(${inset}, r.width / 2)), y = Math.round(r.top + r.height / 2);
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return { state: "off screen", x, y };
    const hit = document.elementFromPoint(x, y);
    return hit && (el.contains(hit) || hit.contains(el)) ? { state: "hit", x, y } : { state: "covered", x, y };
  })()`;
}
