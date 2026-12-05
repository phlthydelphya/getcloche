import { useEffect, useRef, type ReactNode } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { Wordmark } from '../../ds/Wordmark';
import { useTheme } from '../../theme';
import { JourneyGuide } from '../JourneyGuide';
import { startJourney } from '../landingJourney';
import '../landing.css';
import './info.css';

const SUN = 'M12 8a4 4 0 1 1 0 8a4 4 0 1 1 0-8zM12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4';
const MOON = 'M20 14.5A8.5 8.5 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z';

/** The links between the site's pages, in the header and the footer. */
export function SiteLinks({ label }: { label: string }) {
  return (
    <nav className="ln-nav" aria-label={label}>
      <NavLink to="/how-it-works">How it works</NavLink>
      <NavLink to="/transparency">Transparency</NavLink>
      <NavLink to="/uses">Uses & roadmap</NavLink>
    </nav>
  );
}

/** How a reading page moves (owner, 2026-12-04). How it works is the machinery, so it moves like
    one: its line turns tight corners, and each card's move goes in clicks on a straight rail.
    Transparency is about openness, so it flows: its line sweeps round wide bends, and its cards
    drift and sway on curves, easing in late (info.css). */
export type InfoCharacter = 'machine' | 'flow';
const BEND: Record<InfoCharacter, number> = { machine: 6, flow: 72 };

/** The frame of the site's reading pages (How it works, Transparency, Uses), in Lines: the landing's
    page, header and footer (landing.css), so they read as more pages of the same site, and the
    landing's guide line (landingJourney.ts), from the hero's badge round each page's stops to the
    footer's wordmark. */
export function InfoShell({ character, children }: { character: InfoCharacter; children: ReactNode }) {
  const [theme, toggleTheme] = useTheme();
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => (root.current ? startJourney(root.current) : undefined), []);
  return (
    <div ref={root} className={`ln-page info info--${character}`} data-guide-bend={BEND[character]}>
      <header className="ln-top">
        <div className="ln-top-left">
          <Link to="/" className="ln-wordmark" aria-label="Cloche home"><Wordmark /></Link>
          <SiteLinks label="Site" />
        </div>
        <div className="ln-top-right">
          <button type="button" className="ln-round" onClick={toggleTheme} aria-label={theme === 'dark' ? 'Switch to the light page' : 'Switch to the dark page'}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d={theme === 'dark' ? SUN : MOON} />
            </svg>
          </button>
        </div>
      </header>
      <div className="info-main">{children}</div>
      <footer className="ln-foot">
        <Link to="/" className="ln-wordmark ln-wordmark--small" aria-label="Cloche home" data-stop="end"><Wordmark size={20} /></Link>
        <SiteLinks label="Footer" />
        <p className="ln-credit">A PhlthyPhresh production</p>
      </footer>
      <JourneyGuide />
    </div>
  );
}

/** The turn in a headline, in the accent colour (Lines draws no serif). */
export const Em = ({ children }: { children: ReactNode }) => <span className="ln-accent">{children}</span>;

