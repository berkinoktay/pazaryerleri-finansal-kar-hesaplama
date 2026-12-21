import * as React from 'react';

const MOBILE_BREAKPOINT = 768;

/**
 * The phone query, evaluated by the browser exactly like the `phone` custom variant in
 * src/app/globals.css (`@media (width < 768px)`): a column hidden by `phone:hidden` and
 * the replacement this hook renders switch at the same width, fractional widths under
 * browser zoom or display scaling included. Change both together.
 */
export const MOBILE_MEDIA_QUERY = `(width < ${MOBILE_BREAKPOINT}px)`;

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(MOBILE_MEDIA_QUERY);
    const onChange = (): void => {
      setIsMobile(mql.matches);
    };
    mql.addEventListener('change', onChange);
    setIsMobile(mql.matches);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return !!isMobile;
}
