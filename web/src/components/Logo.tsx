/** Dragonfly mark: a simple stroked dragonfly in a rounded tile. */
export function Logo(props: { class?: string }) {
  return (
    <svg class={props.class} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" class="fill-accent" />
      <g fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round">
        <path d="M16 9v15" />
        <path d="M16 12c-3-4-8-4-9-1s4 4 9 2M16 12c3-4 8-4 9-1s-4 4-9 2M16 15c-3 0-7 2-6 4s4 0 6-3M16 15c3 0 7 2 6 4s-4 0-6-3" />
      </g>
      <circle cx="16" cy="8" r="1.6" fill="#fff" />
    </svg>
  );
}
