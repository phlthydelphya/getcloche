export type AvatarProps = { name: string; isYou?: boolean };

/** Decorative roster initials; your own avatar uses the green circle. */
const clayFor = (name: string) => {
  const first = name.trim().charAt(0).toUpperCase();
  return first >= 'A' && first <= 'M';
};

export function Avatar({ name, isYou = false }: AvatarProps) {
  const clay = !isYou && clayFor(name);
  return (
    <span className={`latch-avatar latch-avatar--${clay ? 'accent' : 'front'}`} aria-hidden="true">
      <span className="latch-avatar-initial">{name.trim().charAt(0).toUpperCase()}</span>
    </span>
  );
}
