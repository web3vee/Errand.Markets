'use client';

import { Button } from '@/ui/primitives/button';

/** Opens the browser's print dialog (where "Save as PDF" lives). */
export function PrintButton({ label }: { label: string }) {
  return <Button type="button" variant="secondary" className="print:hidden" onClick={() => window.print()} data-testid="print">{label}</Button>;
}
