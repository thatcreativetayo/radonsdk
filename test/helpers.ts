import type { EmailMessage, EmailSender, SendResult } from "../src/senders/types.js";

/** An in-memory sender that records every message, for assertions in tests. */
export class FakeSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  private counter = 0;

  async send(message: EmailMessage): Promise<SendResult> {
    this.sent.push(message);
    return { id: `fake-${++this.counter}`, provider: "fake" };
  }

  /** The most recently sent message. */
  get last(): EmailMessage | undefined {
    return this.sent[this.sent.length - 1];
  }

  reset(): void {
    this.sent.length = 0;
    this.counter = 0;
  }
}
