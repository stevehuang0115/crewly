/**
 * The Crewly mark, drawn for the current theme.
 *
 * The mark has a red dot, so one black drawing cannot be inverted for dark
 * themes: both drawings are rendered and `glass.css` shows the matching one.
 *
 * @param props.className - size and spacing classes
 * @param props.alt - accessible name; pass "" where the mark is decoration
 * @param props.wordmark - draw the whole logo (mark and "Crewly") instead of the mark alone
 * @returns the two images
 */
export function CrewlyMark({ className = '', alt = 'Crewly', wordmark = false }: { className?: string; alt?: string; wordmark?: boolean }) {
  const [dark, light] = wordmark
    ? ['/logo/crewly-logo-dark.svg', '/logo/crewly-logo-light.svg']
    : ['/logo/crewly-icon-dark.svg', '/logo/crewly-icon.svg'];
  return (
    <>
      <img src={dark} alt={alt} className={`cw-logo-on-dark ${className}`} />
      <img src={light} alt={alt} className={`cw-logo-on-light ${className}`} />
    </>
  );
}
