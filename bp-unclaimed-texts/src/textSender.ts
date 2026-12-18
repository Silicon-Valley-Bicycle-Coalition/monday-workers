// How a text leaves the Worker. Only the dry-run sender exists: it logs that a text *would* go out
// (check-in id and message length, never the number or the words) and sends nothing. A real
// provider (Twilio, or Zoom Phone if its SMS API fits) is a later change, after SVBC picks one and
// registers the number for US business texting (10DLC). See README "Sending real texts".

export interface OutgoingText {
  checkInId: number;
  /** E.164. Never log it. */
  to: string;
  body: string;
}

export interface TextSender {
  readonly kind: 'dry-run';
  send(text: OutgoingText): Promise<void>;
}

export class DryRunSender implements TextSender {
  readonly kind = 'dry-run' as const;

  constructor(private readonly environment: string) {}

  async send(text: OutgoingText): Promise<void> {
    console.log(
      JSON.stringify({
        event: 'bp-unclaimed-dry-run',
        environment: this.environment,
        checkInId: text.checkInId,
        length: text.body.length,
      }),
    );
  }
}

export type SenderKind = 'dry-run';

export function senderFor(kind: SenderKind, environment: string): TextSender {
  if (kind === 'dry-run') return new DryRunSender(environment);
  // Fail closed: a config naming a provider this build doesn't have must not send anything.
  throw new Error(`unknown sender "${String(kind)}"`);
}
