import { A } from '@solidjs/router';
import { Compass } from 'lucide-solid';
import { EmptyState } from '../components/ui';

export function NotFound() {
  return (
    <div class="animate-page pt-16">
      <EmptyState
        icon={<Compass class="size-7" aria-hidden="true" />}
        title="Nothing here"
        body="That page doesn't exist. Head back to the ticket list."
        action={
          <A href="/" class="inline-flex h-10 items-center rounded-full bg-accent px-4 text-[15px] font-medium text-on-accent">
            Go to tickets
          </A>
        }
      />
    </div>
  );
}
