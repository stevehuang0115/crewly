/**
 * The Crewly mark, drawn for the current theme.
 *
 * The mark has a red dot, so one black drawing cannot be inverted for dark
 * themes: both drawings are rendered and `glass.css` shows the matching one.
 *
 * @param props.className - size and spacing classes
 * @param props.alt - accessible name; pass "" where the mark is decoration
 * @returns the two images
 */
export function CrewlyMark({ className = '', alt = 'Crewly' }: { className?: string; alt?: string }) {
  return (
    <>
      <img src="/logo/crewly-icon-dark.svg" alt={alt} className={`cw-logo-on-dark ${className}`} />
      <img src="/logo/crewly-icon.svg" alt={alt} className={`cw-logo-on-light ${className}`} />
    </>
  );
}
