// Solid 1.9 throws when an errored resource is read (resource() or resource.latest), which leaves a page stuck on its
// loading state instead of showing the error. `safe` wraps a resource so reads return undefined while it has an error;
// check `.error` to show it.
import type { Resource } from 'solid-js';

export type SafeResource<T> = (() => T | undefined) & {
  readonly error: any;
  readonly loading: boolean;
  readonly state: Resource<T>['state'];
  readonly latest: T | undefined;
};

export function safe<T>(r: Resource<T>): SafeResource<T> {
  const read = () => (r.error ? undefined : r());
  return Object.defineProperties(read, {
    error: { get: () => r.error },
    loading: { get: () => r.loading },
    state: { get: () => r.state },
    latest: { get: () => (r.error ? undefined : r.latest) },
  }) as SafeResource<T>;
}
