export type NameplateProps = { name: string; isYou?: boolean };

/** The name under a tile or beside a row. Short for one person, and it says you when it is you. */
export function Nameplate({ name, isYou = false }: NameplateProps) {
  return (
    <span className={`latch-nameplate${name.length > 22 ? ' latch-nameplate--ellipsis' : ''}`}>
      {isYou ? 'You · ' : ''}
      {name}
    </span>
  );
}
