/** Matches react-dom's development client build. */
export const REACT_DOM_DEV: RegExp;
/** Returns react-dom-client.development.js with the nested-update probe in it. */
export function patchReactDom(source: string, traceFrom?: number): string;
