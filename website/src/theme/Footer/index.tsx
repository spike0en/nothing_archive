import React from 'react';
import Link from '@docusaurus/Link';
import {
  formatCompactCount,
  formatShortTrackingDate,
  useSiteTelemetry,
} from '../../utils/useSiteTelemetry';
import styles from './styles.module.css';

export default function Footer(): React.JSX.Element {
  const { summary } = useSiteTelemetry();
  const sinceLabel = formatShortTrackingDate(summary?.trackingSince);

  return (
    <footer className="footer footer--dark">
      <div className="container container-fluid">
        <div className="footer__bottom text--center">
          <div className="footer__copyright">
            <div className="footer-custom">
              <div className="footer-links">
                <Link to="/docs/contributing">Contributing</Link>
                <span className="separator">•</span>
                <Link to="/docs/licensing">License</Link>
                <span className="separator">•</span>
                <Link to="/docs/acknowledgements">Credits</Link>
                <span className="separator">•</span>
                <a href="#shortcuts" className="footer-shortcut-trigger" role="button">
                  Shortcuts
                </a>
              </div>
              {summary && (
                <div
                  className={styles.footerStats}
                  title="Daily counts reset at midnight IST (UTC+5:30)"
                  suppressHydrationWarning
                >
                  <span title={`${summary.totalPageviews.toLocaleString()} total visits`}>
                    {formatCompactCount(summary.totalPageviews)}{' '}
                    {summary.totalPageviews === 1 ? 'visit' : 'visits'} since {sinceLabel}
                  </span>
                  <span className={styles.statsSep} aria-hidden="true">
                    ·
                  </span>
                  <span title={`${summary.totalUniqueVisitors.toLocaleString()} unique visitors`}>
                    {formatCompactCount(summary.totalUniqueVisitors)}{' '}
                    {summary.totalUniqueVisitors === 1 ? 'unique visitor' : 'unique visitors'}
                  </span>
                  <span className={styles.statsSep} aria-hidden="true">
                    ·
                  </span>
                  <span title={`${summary.last24hUniqueVisitors.toLocaleString()} unique visitors today (IST)`}>
                    {formatCompactCount(summary.last24hUniqueVisitors)} today (IST)
                  </span>
                </div>
              )}
              <div className="footer-info">
                <span>© 2026 NOTHING ARCHIVE</span>
              </div>
              <div className="footer-disclaimer">
                Not affiliated with Nothing Technology Limited
              </div>
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}
