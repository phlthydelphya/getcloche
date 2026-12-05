/** The lines in the margin of the endings: a borrowed quote and the person it's credited to, as
    a wink. Only the line and the name, never where it comes from. Fixed copy: nothing about the
    call, the room or the person reaches it. One is picked each time a page is drawn. */
export type EndingQuote = { line: string; by: string };
export type QuoteSet = 'ended' | 'removed' | 'left' | 'notFound';

export const ENDING_QUOTES: Record<QuoteSet, readonly EndingQuote[]> = {
  // Everyone has gone, and nothing said was kept.
  ended: [
    { line: 'I think we’re alone now. There doesn’t seem to be anyone around.', by: 'Tiffany' },
    { line: 'Hello darkness, my old friend…', by: 'Gob Bluth' },
    { line: 'All by myself…', by: 'Buster Bluth' },
    { line: 'Let’s never speak of this again.', by: 'Jacqueline White' },
    { line: 'Nothing makes me happier than them doing nothing.', by: 'Bob Belcher' },
    { line: 'There’s always money in the banana stand.', by: 'George Bluth Sr.' },
  ],
  // The host showed this guest the door.
  removed: [
    { line: 'You don’t have to go home, but you can’t stay here.', by: 'Semisonic' },
    { line: 'Never go with a hippie to a second location.', by: 'Jack Donaghy' },
    { line: 'If she were a spice, she’d be flour.', by: 'Louise Belcher' },
  ],
  // This person stepped out on their own.
  left: [
    { line: 'I’m sailing away… set an open course for the virgin sea…', by: 'Eric Cartman' },
    { line: 'Working on my night cheese!', by: 'Liz Lemon' },
    { line: 'Goodbye horses… I’m flying over you.', by: 'Buffalo Bill' },
    { line: 'Together forever and never to part…', by: 'Dennis Reynolds' },
    { line: 'I’m gonna get real weird with it.', by: 'Frank Reynolds' },
  ],
  // There was never a room at this address.
  notFound: [
    { line: 'I’m not really here! I’m a mirage!', by: 'Kimmy Schmidt' },
    { line: 'Nothing to see here! Keep moving, gentrifiers!', by: 'Lillian Kaushtupper' },
  ],
};

export function pickQuote(set: QuoteSet, random: () => number = Math.random): EndingQuote {
  const lines = ENDING_QUOTES[set];
  return lines[Math.min(lines.length - 1, Math.floor(random() * lines.length))];
}
