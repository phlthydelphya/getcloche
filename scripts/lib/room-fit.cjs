'use strict';
// Runs in the page (Playwright serializes it), so it must stay self-contained.
// An empty list means the room fits: nothing in the stage is clipped or pushed out of
// the viewport, the page never scrolls, and the raw log is not shown. A panel may
// overlay the stage below 1100 px (room.css:244-256); from 1100 px it may not (Q2).
function fitProblems() {
  const vw = window.innerWidth, vh = window.innerHeight, px = 0.5;
  const box = el => el.getBoundingClientRect();
  const inside = (b, o) => b.top >= o.top - px && b.left >= o.left - px && b.bottom <= o.bottom + px && b.right <= o.right + px;
  const overlaps = (a, b) => a.left < b.right - px && b.left < a.right - px && a.top < b.bottom - px && b.top < a.bottom - px;
  const viewport = { top: 0, left: 0, bottom: vh, right: vw };
  const problems = [];
  const doc = document.scrollingElement;
  if (doc.scrollHeight > vh + px || doc.scrollWidth > vw + px) problems.push(`the page scrolls (${doc.scrollWidth}x${doc.scrollHeight})`);
  // The pre-join (C1, STL-1 (a)) comes before the room: each of its visible controls sits inside the
  // viewport and takes a tap at its centre. A control in a scrolling list (the settings panel's
  // device lists, UI Pass 3) is in reach if its list is, and is judged once scrolled into its list,
  // as the room's knock list is below.
  const prejoin = document.querySelector('.latch-prejoin');
  if (prejoin) {
    const listOf = el => {
      for (let p = el.parentElement; p && p !== prejoin; p = p.parentElement) {
        const o = getComputedStyle(p).overflowY;
        if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight + 1) return p;
      }
      return null;
    };
    for (const el of prejoin.querySelectorAll('button, input, select')) {
      if (el.closest('[hidden]') || !el.checkVisibility()) continue;
      // A device picker's text is every option, so it goes by its aria-label.
      const label = (el.tagName === 'SELECT' ? el.getAttribute('aria-label') : el.textContent || el.getAttribute('aria-label')) || el.tagName;
      const list = listOf(el);
      if (list) {
        if (!inside(box(list), viewport)) { problems.push(`"${label}" is out of reach`); continue; }
        el.scrollIntoView({ block: 'nearest' });
      }
      const b = box(el);
      if (!inside(b, viewport)) { problems.push(`"${label}" is out of reach`); continue; }
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      if (hit === el || (hit && el.contains(hit))) continue;
      problems.push(`"${label}" is covered by ${hit ? hit.tagName.toLowerCase() + [...hit.classList].map(c => `.${c}`).join('') : 'nothing'}`);
    }
    return problems;
  }
  const room = document.querySelector('.latch-room');
  const stage = document.querySelector('.latch-room-stage');
  const tiles = document.querySelector('.latch-room-tiles');
  if (!room || !stage || !tiles) return ['no room on the page'];
  if (!inside(box(stage), viewport)) problems.push('the stage leaves the viewport');
  if (stage.scrollHeight > stage.clientHeight + 1) problems.push(`the stage overflows by ${stage.scrollHeight - stage.clientHeight}px`);
  if (tiles.scrollHeight > tiles.clientHeight + 1) problems.push(`the tiles overflow by ${tiles.scrollHeight - tiles.clientHeight}px`);
  const t = box(tiles);
  for (const v of tiles.querySelectorAll('video')) {
    if (v.closest('[hidden]')) continue;
    const b = box(v);
    if (b.width < 1 || b.height < 1) problems.push('a video has no size');
    else if (!inside(b, t)) problems.push('a video is cut off');
  }
  // A control inside a scrolling list (the knock list) is in reach if its list is.
  const scroller = el => {
    for (let p = el.parentElement; p && p !== stage; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if (o === 'auto' || o === 'scroll') return p;
    }
    return null;
  };
  const name = el => el.textContent || el.getAttribute('aria-label') || el.tagName;
  for (const el of stage.querySelectorAll('button, input')) {
    if (el.closest('[hidden]')) continue;
    if (!inside(box(scroller(el) ?? el), viewport)) problems.push(`"${name(el)}" is out of reach`);
  }
  // The dock never wraps, so a dock too wide for its stage spills past both ends: past the window,
  // or under an open panel. Each of its controls sits inside the stage.
  const s = box(stage);
  for (const el of stage.querySelectorAll('.latch-dock-bar [data-dock]')) {
    if (el.checkVisibility() && !inside(box(el), s)) problems.push(`"${el.getAttribute('aria-label') || name(el)}" spills out of the stage`);
  }
  // The dock floats over the stage, so a control can be on screen and still not take a tap; so can one
  // under any other box (STL #9: in WebKit the guest preview lay over the name field and Knock).
  // Scroll it into its list first, so a knock row below the fold is judged where a user would see it.
  // Q2: below 1100 px an open panel may overlay the stage, because the user can close it; so a flyout
  // over a control passes there, but only if the control takes the tap once the flyouts are out of the way.
  const what = el => el.tagName.toLowerCase() + [...el.classList].map(c => `.${c}`).join('');
  const flyouts = document.querySelector('.latch-room-flyouts');
  const clearUnderFlyouts = (el, x, y) => {
    const visibility = flyouts.style.visibility;
    flyouts.style.visibility = 'hidden';
    try {
      const under = document.elementFromPoint(x, y);
      return !!under && (under === el || el.contains(under));
    } finally {
      flyouts.style.visibility = visibility;
    }
  };
  for (const el of document.querySelectorAll('.latch-room-tiles button, .latch-room-tiles input, .latch-room-notices button, .latch-room-notices input')) {
    if (el.closest('[hidden]') || !el.checkVisibility()) continue;
    el.scrollIntoView({ block: 'nearest' });
    const b = box(el);
    const x = b.left + b.width / 2, y = b.top + b.height / 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || hit === el || el.contains(hit)) continue;
    if (room.dataset.layout !== 'stack' && hit.closest('.latch-room-flyouts') && clearUnderFlyouts(el, x, y)) continue;
    problems.push(hit.closest('.latch-dock') ? `"${name(el)}" is under the dock` : `"${name(el)}" is covered by ${what(hit)}`);
  }
  for (const panel of document.querySelectorAll('[data-panel-id]')) {
    const id = panel.dataset.panelId;
    if (!inside(box(panel), viewport)) problems.push(`panel ${id} leaves the viewport`);
    if (room.dataset.layout === 'stack' && overlaps(box(panel), box(stage))) problems.push(`panel ${id} covers the stage`);
    const body = panel.querySelector('.latch-flyout-body');
    if (!body) continue;
    if (body.scrollWidth > body.clientWidth + 1) problems.push(`panel ${id} scrolls sideways`);
    body.scrollTop = body.scrollHeight;
    const buttons = body.querySelectorAll('button');
    const last = buttons[buttons.length - 1];
    if (last && !inside(box(last), box(body))) problems.push(`panel ${id}: the last action cannot be reached`);
    body.scrollTop = 0;
  }
  const log = document.getElementById('log');
  if (log && log.checkVisibility()) problems.push('the raw log is visible');
  // A5 (E29): where ::-webkit-scrollbar is used, the standard properties must stay `auto`, or they would switch it off.
  if (CSS.supports('selector(::-webkit-scrollbar)')) {
    for (const el of [document.documentElement, ...document.querySelectorAll('.latch-flyout-body, .latch-legacy-notices')]) {
      const cs = getComputedStyle(el);
      if ((cs.scrollbarWidth ?? 'auto') !== 'auto' || (cs.scrollbarColor ?? 'auto') !== 'auto') problems.push(`${el.className || el.tagName}: standard scrollbar properties are set (${cs.scrollbarWidth}, ${cs.scrollbarColor})`);
    }
  }
  return problems;
}

module.exports = { fitProblems };
