import { EventEmitter } from 'events';
import type { ISessionInfo } from '@/types/timeline';

interface IAgyHookEvents {
  on(event: 'session-info', listener: (tmuxSession: string, info: ISessionInfo) => void): this;
  emit(event: 'session-info', tmuxSession: string, info: ISessionInfo): boolean;
  off(event: 'session-info', listener: (tmuxSession: string, info: ISessionInfo) => void): this;
}

const g = globalThis as unknown as { __ptAgyHookEvents?: EventEmitter };
if (!g.__ptAgyHookEvents) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  g.__ptAgyHookEvents = emitter;
}

export const agyHookEvents = g.__ptAgyHookEvents as unknown as IAgyHookEvents;
