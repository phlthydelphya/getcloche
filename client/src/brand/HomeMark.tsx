import type { ComponentPropsWithoutRef, MouseEvent, ReactNode, Ref } from 'react';
import './homeMark.css';

type HomeMarkProps = Omit<ComponentPropsWithoutRef<'a'>, 'href' | 'onClick' | 'className' | 'children'> & {
  children: ReactNode;
  onLeave?: () => void;
  /** Opt-in: a plain click asks first instead of leaving. The link stays put and `onAsk` runs;
      going home is then the caller's to do. A modifier or middle click still opens home in a new
      tab, and nothing closes. */
  onAsk?: () => void;
  className?: string;
  ref?: Ref<HTMLAnchorElement>;
};

/** The logo is always the way home: a plain link to the front page, so it works inside the router
    and outside it (the bootstrap's unknown-host screen). `onLeave` runs first where leaving has
    something to close cleanly (a call, a knock); the page load to / then does the rest. */
export function HomeMark({ children, onLeave, onAsk, className, ...rest }: HomeMarkProps) {
  const click = (event: MouseEvent<HTMLAnchorElement>) => {
    // A new tab or window leaves this page alone, so there is nothing to close here.
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    if (onAsk) {
      event.preventDefault();
      onAsk();
      return;
    }
    onLeave?.();
  };
  return (
    <a href="/" {...rest} className={className ? `home-mark ${className}` : 'home-mark'} onClick={onLeave || onAsk ? click : undefined}>
      {children}
    </a>
  );
}
