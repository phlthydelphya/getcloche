import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useMatch } from 'react-router-dom';
import { Curtain } from '../meeting/room/Curtain';
import { motionAllowed } from '../motion';
import { isPublicPage, isRoomLocator } from '../routes/registry';

/** Run the arch once when navigation opens a room. */
export function PageCurtain() {
  const { pathname, key } = useLocation();
  const room = useMatch('/:roomId')?.params.roomId;
  const previous = useRef(pathname);
  const [active, setActive] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (previous.current === pathname) return;
    previous.current = pathname;
    setActive(room && !isPublicPage(pathname) && isRoomLocator(room) && motionAllowed() ? key : null);
  }, [pathname, key, room]);

  const done = useCallback(() => {
    setActive(current => current === active ? null : current);
  }, [active]);

  return active === null ? null : <Curtain key={active} state="leaving" onDone={done} />;
}
