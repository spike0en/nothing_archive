import React from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import clsx from 'clsx';
import ChangelogDiff from '../components/ChangelogDiff';
import styles from './compare.module.css';

export default function ComparePage(): React.JSX.Element {
  return (
    <Layout
      title="Upgrade Path & Cumulative Changelogs"
      description="See every Nothing OS change between your current build and a target update, plus the shortest OTA upgrade path."
    >
      <main className={clsx('container', styles.compareMain)}>
        <header className={styles.pageHeader}>
          <h1 className={styles.pageTitle}>What Changed Since My Build</h1>
          <p className={styles.pageSubtitle}>
            Compare two builds to see all intermediate changelogs and the recommended OTA update path.{' '}
            <Link to="/docs/firmware">Browse all firmware</Link>
          </p>
        </header>
        <ChangelogDiff />
      </main>
    </Layout>
  );
}
