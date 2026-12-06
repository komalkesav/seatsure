import type { OtpSender } from '../src/otp';

// Stands in for an email provider: keeps the codes so a test can read them.
export class FakeOtpSender implements OtpSender {
  readonly demo = false;
  readonly sent: { email: string; code: string }[] = [];

  async send(email: string, code: string): Promise<void> {
    this.sent.push({ email, code });
  }

  lastCode(email: string): string | undefined {
    return this.sent.filter((s) => s.email === email).at(-1)?.code;
  }
}
