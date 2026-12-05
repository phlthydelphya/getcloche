import { OfflineLayout } from '../layouts/OfflineLayout';

/** Its own doorway page, outside the site layout, so the wordmark shows once. Its art is drawn
    inline: there may be no connection to fetch a picture. */
export function Offline() {
  return (
    <OfflineLayout
      kind="offline"
      chip="Off the line"
      title="You're offline"
      lede="Rooms need a connection. Reconnect and try again."
      onRetry={() => location.reload()}
    />
  );
}
