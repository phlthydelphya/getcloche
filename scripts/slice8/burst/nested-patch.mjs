// Slice 8 Finding 6: React keeps its nested-update count private. This patch for the
// development build of react-dom records the highest count reached in
// globalThis.__latchNested (React throws #185 past 50) and, once the count is 8 or more
// (a build's traceFrom, or globalThis.__latchTraceFrom, to change it), keeps the last 400 scheduled updates in
// globalThis.__latchChain: count, lane, component and caller. Test builds only.
const marker = /\?\s*nestedUpdateCount\+\+/;
const entry = 'function scheduleUpdateOnFiber(root, fiber, lane) {';

export const REACT_DOM_DEV = /react-dom-client\.development\.js$/;

export function patchReactDom(source, traceFrom = 8) {
  if (!marker.test(source) || !source.includes(entry)) throw new Error('nested-patch: React changed; patch points not found');
  const trace = `${entry}
    if (nestedUpdateCount >= (globalThis.__latchTraceFrom ?? ${Number(traceFrom)})) { var latchChain = globalThis.__latchChain || (globalThis.__latchChain = []);
      latchChain.push(nestedUpdateCount + ' lane=' + lane + ' ' + (getComponentNameFromFiber(fiber) || '?')
        + ' passive=' + isFlushingPassiveEffects + ' ' + String(new Error().stack).split('\\n').slice(2, 8).map(function (s) { return s.trim(); }).join(' < '));
      latchChain.length > 400 && latchChain.shift(); }`;
  return source
    .replace(marker, '? (globalThis.__latchNested = Math.max(globalThis.__latchNested || 0, ++nestedUpdateCount))')
    .replace(entry, trace);
}
