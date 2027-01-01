import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { CrewlyMark } from './CrewlyMark';

describe('CrewlyMark', () => {
  it('renders one drawing per theme with the given classes and name', () => {
    const { container } = render(<CrewlyMark className="h-6 w-6" />);
    const [dark, light] = Array.from(container.querySelectorAll('img'));
    expect(dark.getAttribute('src')).toBe('/logo/crewly-icon-dark.svg');
    expect(dark.className).toBe('cw-logo-on-dark h-6 w-6');
    expect(light.getAttribute('src')).toBe('/logo/crewly-icon.svg');
    expect(light.className).toBe('cw-logo-on-light h-6 w-6');
    expect(dark.getAttribute('alt')).toBe('Crewly');
  });

  it('draws the mark with the name as one picture when asked for the wordmark', () => {
    const { container } = render(<CrewlyMark wordmark />);
    expect(Array.from(container.querySelectorAll('img'), (i) => i.getAttribute('src'))).toEqual([
      '/logo/crewly-logo-dark.svg',
      '/logo/crewly-logo-light.svg',
    ]);
  });
});
