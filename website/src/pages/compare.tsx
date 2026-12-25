import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import ChangelogDiff from '../components/ChangelogDiff';

export default function ComparePage(): React.JSX.Element {
  return (
    <Layout
      title="Upgrade Path & Cumulative Changelogs"
      description="See every Nothing OS change between your current build and a target update, plus the shortest OTA upgrade path."
    >
      <main className="container" style={{ paddingTop: '2rem', paddingBottom: '4rem' }}>
        <header style={{ marginBottom: '1.5rem' }}>
          <h1 style={{ fontFamily: 'var(--f-headline)', fontWeight: 400, fontSize: 'clamp(1.5rem, 4vw, 2rem)', marginBottom: '0.5rem' }}>
            What Changed Since My Build
          </h1>
          <p style={{ margin: 0, color: 'var(--ifm-color-emphasis-700)' }}>
            Pick your current build and target update to read all intermediate changelogs and find the shortest Full or Delta OTA path.{' '}
            <Link to="/docs/firmware">Open firmware downloads</Link>
          </p>
        </header>
        <ChangelogDiff />
      </main>
    </Layout>
  );
}
