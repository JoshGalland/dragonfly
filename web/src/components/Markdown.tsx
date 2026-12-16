import { renderMarkdown } from '../lib/markdown';
import { cx } from './ui';

/** Untrusted Markdown (notes, issue text), rendered and sanitised; styled by `.md` in app.css. */
export function Markdown(props: { text: string; class?: string }) {
  return <div class={cx('md', props.class)} innerHTML={renderMarkdown(props.text)} />;
}
