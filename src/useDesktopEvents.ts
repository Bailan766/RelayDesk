import { useEffect, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** Late listener registrations are disposed even when the page unmounts during IPC. */
export function useDesktopEvents(handlers: {
  tray: (action: string) => void;
  hotkey: (action: string) => void;
  network: (event: { kind: string }) => void;
  proxyGuard: (event: { status: string }) => void;
}) {
  const current = useRef(handlers); current.current = handlers;
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    const listeners: (() => void)[] = [];
    const register = <T,>(name: string, handler: (payload: T) => void) => {
      void listen<T>(name, event => { if (alive) handler(event.payload); }).then(dispose => {
        if (alive) listeners.push(dispose); else dispose();
      }).catch(() => {});
    };
    register<string>('tray-action', value => current.current.tray(value));
    register<string>('hotkey-action', value => current.current.hotkey(value));
    register<{ kind: string }>('network-watch', value => current.current.network(value));
    register<{ status: string }>('system-proxy-guard', value => current.current.proxyGuard(value));
    return () => { alive = false; listeners.forEach(dispose => dispose()); };
  }, []);
}
