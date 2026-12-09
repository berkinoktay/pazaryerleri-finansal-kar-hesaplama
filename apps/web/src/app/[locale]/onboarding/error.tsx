'use client';

import { ErrorFallback } from '@/components/common/error-fallback';

export default function OnboardingSegmentError({
  error,
  reset,
  retry,
}: {
  error: Error & { digest?: string };
  reset: () => void;
  retry: () => void;
}): React.ReactElement {
  return <ErrorFallback error={error} reset={reset} retry={retry} />;
}
