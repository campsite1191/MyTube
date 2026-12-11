/**
 * Shared fake-element factory for DOM unit tests. One small element shape
 * (id/class/text/style, child list, append/remove) built consistently, so
 * per-test fakes cannot drift from each other — or from the real DOM
 * invariants the code under test relies on (e.g. a contained node's parent
 * chain passes through its container). Tests needing more (geometry,
 * querySelectorAll, focus attributes) extend the returned object locally.
 */
export interface FakeElement {
  id: string;
  className: string;
  textContent: string;
  isConnected: boolean;
  style: { display: string };
  children: FakeElement[];
  appendChild(child: FakeElement): FakeElement;
  remove(): void;
}

/** Builds one fake element; `onRemove` runs inside `remove()` after disconnecting. */
export function makeFakeElement(options: { onRemove?: () => void } = {}): FakeElement {
  const element: FakeElement = {
    id: '',
    className: '',
    textContent: '',
    isConnected: true,
    style: { display: '' },
    children: [],
    appendChild(child: FakeElement): FakeElement {
      element.children.push(child);
      return child;
    },
    remove(): void {
      element.isConnected = false;
      options.onRemove?.();
    },
  };
  return element;
}
