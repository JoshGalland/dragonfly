// Text someone is in the middle of typing (an answer to an ask, a reason), kept by key in this tab's sessionStorage:
// it survives the row being rebuilt, leaving the page and a reload of the tab, until it is sent (then clear it).
// Every user of one key shares one signal, so two boxes for the same thing stay in step.
import { createRoot, createSignal, type Accessor } from 'solid-js';

const PREFIX = 'dfly.draft.';
const signals = new Map<string, [Accessor<string>, (v: string) => void]>();

const read = (key: string) => {
  try {
    return sessionStorage.getItem(PREFIX + key) ?? '';
  } catch {
    return '';
  }
};
const write = (key: string, v: string) => {
  try {
    if (v) sessionStorage.setItem(PREFIX + key, v);
    else sessionStorage.removeItem(PREFIX + key);
  } catch {
    // storage full or blocked: the text is still kept in memory for this page
  }
};

/** The draft for a key, as [text, setText]. Setting '' forgets it. */
export function draft(key: string): [Accessor<string>, (v: string) => void] {
  let s = signals.get(key);
  if (!s) {
    const [get, set] = createRoot(() => createSignal(read(key)));
    s = [
      get,
      (v: string) => {
        set(v);
        write(key, v);
      },
    ];
    signals.set(key, s);
  }
  return s;
}
