// `Protocol` lives in a shared leaf module so this file and session.ts do not
// import each other: the conduit records into session turns, and a turn's
// `messages` are Protocols. It is re-exported here so the many
// `import { Protocol } from './conduit'` call sites keep working unchanged.
// Both imports are type-only, i.e. erased at runtime.
import type { Protocol } from '../common/protocol';
import type { AxleSession } from './session';

export type { Protocol };

/** Simple event object mimicking asyncio.Event */
class AsyncEvent {
  private _isSet: boolean = false;
  private _waiters: Array<() => void> = [];

  isSet(): boolean {
    return this._isSet;
  }

  set(): void {
    this._isSet = true;
    for (const resolve of this._waiters) {
      resolve();
    }
    this._waiters = [];
  }

  clear(): void {
    this._isSet = false;
  }

  wait(): Promise<void> {
    if (this._isSet) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this._waiters.push(resolve);
    });
  }
}

export abstract class Conduit {
  /**
   * Every send method takes the session OBJECT the protocol belongs to. When it
   * is supplied the outgoing Protocol is appended to the active turn of that
   * session inside the very same call, so what the UI receives and what the
   * session records can never drift apart: the session owns the append, the
   * conduit keeps no state and the session travels with the call, so a message
   * can never be recorded into a session other than the one it was sent for.
   *
   * The stored copy includes a copy of `misc`, so the history is independent of
   * the object handed to the transport. Callers that hold no session (the log
   * and tail conduits) omit the argument and nothing is recorded, which is the
   * same behavior as a session without an active turn.
   */
  abstract send(protocol: Protocol, session?: AxleSession | null): void;
  abstract sendMessage(id: string, message: string, format?: string, content?: string, session?: AxleSession | null): void;
  abstract sendAsync(protocol: Protocol, session?: AxleSession | null): Promise<void>;
  abstract sendMessageAsync(id: string, message: string, format?: string, content?: string, session?: AxleSession | null): Promise<void>;
}

export class QueuedConduit extends Conduit {
  private _queue: any[] = [];
  private _event: AsyncEvent = new AsyncEvent();
  private _subscribers: Array<(message: any) => Promise<void>> = [];
  private _running: boolean = false;
  private _task: Promise<void> | null = null;

  // --- Conduit interface ---

  sendMessage(id: string, message: string, format: string = '', content: string = '', session: AxleSession | null = null): void {
    const signal = '';
    const protocol: Protocol = {id, message, format, content, signal, misc: {}};
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    this.enqueue(protocol);
  }

  send(protocol: Protocol, session: AxleSession | null = null): void {
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    this.enqueue(protocol);
  }

  async sendAsync(protocol: Protocol, session: AxleSession | null = null): Promise<void> {
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    await this.enqueueAsync(protocol);
  }

  async sendMessageAsync(id: string, message: string, format: string = '', content: string = '', session: AxleSession | null = null): Promise<void> {
    const signal = '';
    const protocol: Protocol = {id, message, format, content, signal, misc:{}};
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    await this.enqueueAsync(protocol);
  }

  // --- Public API for callers ---

  enqueue(message: any): void {
    this._queue.push(message);
    this._event.set();
  }

  async enqueueAsync(message: any): Promise<void> {
    this._queue.push(message);
    this._event.set();
  }

  subscribe(callback: (message: any) => Promise<void>): void {
    this._subscribers.push(callback);
  }

  // --- Lifecycle ---

  start(): void {
    if (this._running) {
      return;
    }
    this._running = true;
    // In a browser/Node environment, there's always an event loop.
    // We simply start the async processing loop.
    this._task = this._processLoop();
  }

  stop(): void {
    this._running = false;
    this._event.set();
  }

  // --- Internal ---

  private async _processLoop(): Promise<void> {
    while (this._running) {
      if (this._queue.length === 0) {
        // No messages yet - wait for the event to be set by enqueue().
        this._event.clear();
        await this._event.wait();
        continue;
      }

      const message = this._queue.shift();
      for (const callback of this._subscribers) {
        try {
          await callback(message);
        } catch (e: any) {
          console.log(`QueuedConduit: subscriber error: ${e}`);
        }
      }
    }
  }
}

export class ConsoleConduit extends Conduit {
  send(protocol: Protocol, session: AxleSession | null = null): void {
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    if (protocol.message) {
      console.log(protocol.message);
    }
  }

  async sendAsync(protocol: Protocol, session: AxleSession | null = null): Promise<void> {
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    if (protocol.message) {
      console.log(protocol.message);
    }
  }

  sendMessage(id: string, message: string, format: string = '', content: string = '', session: AxleSession | null = null): void {
    const signal = '';
    const protocol: Protocol = {id, message, format, content, signal, misc: {}};
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    if (message) {
      console.log(message);
    }
  }

  async sendMessageAsync(id: string, message: string, format: string = '', content: string = '', session: AxleSession | null = null): Promise<void> {
    const signal = '';
    const protocol: Protocol = {id, message, format, content, signal, misc: {}};
    if (session != null) {
      session.appendMessage({ ...protocol, misc: { ...protocol.misc } });
    }
    if (message) {
      console.log(message);
    }
  }
}
