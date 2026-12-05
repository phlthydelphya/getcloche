import { Link, Outlet, useLocation } from 'react-router-dom';
import { Wordmark } from '../ds/Wordmark';
import { isPublicPage } from '../routes/registry';
import { useTier } from '../tier/TierProvider';
import { useScrollReveal } from './useScrollReveal';
import { useSiteBlur } from './useSiteBlur';
import './site.css';

export function SiteLayout() {
  const { customerName } = useTier();
  const blur = useSiteBlur();
  useScrollReveal(blur.ref);
  // The landing and the reading pages draw their own header, with the page links and the theme switch.
  const ownHeader = isPublicPage(useLocation().pathname);
  return (
    <div className="site" {...blur}>
      {ownHeader ? null : <header className="site-header">
        <Link to="/" className="wordmark"><Wordmark /></Link>
        {customerName ? (
          <>
            <span className="site-header-divider" aria-hidden="true" />
            <span className="customer">{customerName}</span>
          </>
        ) : null}
      </header>}
      <main className="site-main"><Outlet /></main>
    </div>
  );
}
