import { ComponentType } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { Spinner, toast } from '../ui';

/** A component whose code is fetched the first time it is shown. */
export function lazy<P extends object>(load: () => Promise<ComponentType<P>>) {
  let loaded: ComponentType<P> | null = null;
  return function Lazy(props: P) {
    const [C, setC] = useState<ComponentType<P> | null>(() => loaded);
    useEffect(() => {
      if (C) return;
      load().then(
        (c) => {
          loaded = c;
          setC(() => c);
        },
        () => toast('This part of Lightleaf could not be loaded. Reload the page to try again.', 'error'),
      );
    }, []);
    return C ? <C {...props} /> : <div class="pad center"><Spinner /></div>;
  };
}
