/** The guide line's own pieces, which landingJourney.ts finds by their data attributes: the line,
    its ghost, the head with its halo, and the chapter pill. On the landing and the reading pages. */
export function JourneyGuide() {
  return (
    <>
      <svg className="ln-guide" data-guide-svg aria-hidden="true" width="1" height="1" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path className="ln-guide-ghost" data-guide-ghost d="M 0 0" />
        <path className="ln-guide-path" data-guide-path d="M 0 0" />
        <g className="ln-guide-head" data-guide-head transform="translate(-40 -40)">
          <circle className="ln-guide-halo" r="16" />
          <circle className="ln-guide-dot" r="8" />
          <circle className="ln-guide-core" r="3" />
        </g>
      </svg>
      <div className="ln-guide-pill" data-guide-pill aria-hidden="true">
        <span className="ln-guide-num" data-guide-num hidden />
        <span data-guide-name>Follow the line</span>
      </div>
    </>
  );
}
