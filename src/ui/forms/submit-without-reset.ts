'use client';

import { startTransition, type FormEvent } from 'react';

/**
 * React 19 resets a form's uncontrolled fields after its `action` runs, so a server-side
 * validation error ("take out the phone number", "price too low") would wipe everything the
 * person typed. Submitting through this handler dispatches the same action without the reset.
 * Keep `action={formAction}` on the form too, so it still works before JavaScript loads.
 * Pair with the `pending` flag from useActionState for the submit button (useFormStatus won't see it).
 */
export function submitWithoutReset(dispatch: (fd: FormData) => void, before?: (form: HTMLFormElement) => void) {
  return (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    before?.(form);
    const submitter = (e.nativeEvent as SubmitEvent).submitter as HTMLElement | null;
    const fd = new FormData(form, submitter);
    startTransition(() => dispatch(fd));
  };
}
