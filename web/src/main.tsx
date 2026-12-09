import { render } from 'solid-js/web';
import { App } from './App';
import './style.css';

// Clean up any legacy Service Worker left over from an older deployment on the same origin.
navigator.serviceWorker?.getRegistrations?.().then((regs) => {
  for (const reg of regs) void reg.unregister();
}).catch(() => {});

render(() => <App />, document.getElementById('app')!);
