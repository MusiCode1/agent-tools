import type { Chat, Contact, Doorbell, Listener, Menu, Message, registration, scheduledTasks } from "./core";

export interface Chats {
  /** Finds exactly one chat, and returns its newest messages, oldest first. */
  open(query: string, limit: number): Promise<{ chat: Chat; messages: Message[] }>;
  latest(chat: Chat, limit: number, sender?: string): Promise<Message[]>;
  contacts(query: string): Promise<Contact[]>;
  /** Sends as the user and returns the ref of the new message. */
  send(chat: Chat, text: string): Promise<string>;
  /** Recent messages that offer something below their text, by ref. */
  menus(chat: Chat, limit: number): Promise<Map<string, Menu>>;
  /** Picks a choice as the user and returns the ref of the reply it sends. */
  choose(chat: Chat, messageId: string, optionId: string): Promise<string>;
}

export interface Bell {
  /** `null` when the listener is unknown there. Rejects when there is no answer. */
  status(id: string): Promise<Doorbell>;
  put(id: string, body: ReturnType<typeof registration>): Promise<void>;
  remove(id: string): Promise<void>;
}

export type Thread = {
  threadId: string; projectId: string; instanceId: string; model: string;
  runtimeMode: string; interactionMode: string; archived: boolean;
};

type Tasks = ReturnType<typeof scheduledTasks>;

export interface T3 {
  thread(id: string): Promise<Thread>;
  /** Creates or replaces a scheduled task of the thread. A webhook task returns its path. */
  save(thread: Thread, task: Tasks["hook"] | Tasks["check"]): Promise<string | undefined>;
  /** Succeeds also when the task is already gone. */
  remove(taskId: string): Promise<void>;
}

export interface Store {
  all(): Listener[];
  get(id: string): Listener | undefined;
  save(listener: Listener): void;
  /** Rereads the listener first, because the timed check and a read can run at the same time. */
  change(id: string, change: (listener: Listener) => Partial<Listener>): void;
  remove(id: string): void;
}

export interface Ports {
  chats: Chats; bell: Bell; t3: T3; store: Store;
  now(): number;
  time(ts: number): string;
  random(bytes: number): string;
  /** The shell command that T3 runs for the timed check. */
  checkCommand(id: string): string;
}
