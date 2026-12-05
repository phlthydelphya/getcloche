import type { ReactNode } from 'react';
import { Flyout } from './Flyout';

export type FlyoutPanel = {
  id: string;
  key?: string;
  tools?: ReactNode;
  footer?: ReactNode;
  title: string;
  count?: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onClose: () => void;
  content: ReactNode;
};

export type FlyoutStackProps = { panels: FlyoutPanel[] };

/** Up to two panels, top to bottom. One panel takes the whole column. When both are open the
    first is held to 42% and the second takes what is left; a collapsed panel is only its
    header, and the other one takes the space. */
export function FlyoutStack({ panels }: FlyoutStackProps) {
  if (panels.length === 0) return null;
  const open = panels.map((panel, index) => (!panel.collapsed ? index : -1)).filter(index => index >= 0);
  const bothOpen = open.length > 1;
  // One open panel takes the column. Two open panels hold the first to 42% and the second
  // takes what is left. One collapsed panel is only its header, and the open one takes the space.
  const filling = open.length === 1 ? open[0] : bothOpen ? panels.length - 1 : -1;
  return (
    <div className="latch-flyout-stack">
      {panels.map((panel, index) => (
        <Flyout
          key={panel.key ?? panel.id}
          id={panel.id}
          title={panel.title}
          count={panel.count}
          collapsed={panel.collapsed}
          onToggleCollapsed={panel.onToggleCollapsed}
          onClose={panel.onClose}
          content={panel.content}
          tools={panel.tools}
          footer={panel.footer}
          className={index === filling ? 'latch-flyout--fill' : undefined}
          style={bothOpen && index === 0 ? { maxHeight: '42%' } : undefined}
        />
      ))}
    </div>
  );
}
