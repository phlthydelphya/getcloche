import { Component, type ReactNode } from 'react';
import { OfflineLayout } from '../layouts/OfflineLayout';

export class RouteErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    // Most often a part of the page that couldn't be fetched, so the arch, not a picture.
    return (
      <OfflineLayout
        kind="not-loaded"
        chip="Not loaded"
        title="This page didn’t load."
        lede="Try again, or head back to the start."
        onRetry={() => location.reload()}
      />
    );
  }
}
