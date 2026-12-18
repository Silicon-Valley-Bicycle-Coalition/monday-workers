// Which deployment this isolate is: production (the default) or sandbox (`wrangler deploy --env
// sandbox`, which sets the ENVIRONMENT var). Mirrors bp-feedback-notify/src/environment.ts — kept
// as its own copy per this repo's "each Worker is self-contained" convention.
import type { CheckInBoardConfig, EventBoardConfig } from './boards';
import type { SenderKind } from './textSender';

export type Environment = 'production' | 'sandbox';

export interface EnvironmentBindings {
  ENVIRONMENT?: string;
}

export function environmentOf(env: EnvironmentBindings): Environment {
  const value = env.ENVIRONMENT;
  if (value === undefined || value === '' || value === 'production') return 'production';
  if (value === 'sandbox') return 'sandbox';
  // Fail closed: an unrecognized name could be a typo'd "sandbox" about to hit production config.
  throw new Error(`ENVIRONMENT var must be "sandbox" or unset (production); got "${value}"`);
}

export interface WorkerConfig {
  // Both null in production until the live BP Check-ins board and the live "Unclaimed Texts"
  // column exist: the Worker then answers 500 and texts no one.
  event: EventBoardConfig | null;
  checkIns: CheckInBoardConfig | null;
  // Only "dry-run" exists: it logs and sends nothing (src/textSender.ts).
  sender: SenderKind;
  // A cost and mistake guard: an event with more eligible guests than this gets no texts at all and
  // reads Send Failed, so a wrong Event Key can't text a whole season's check-ins.
  maxTextsPerEvent: number;
}

export function configFor(env: EnvironmentBindings, production: WorkerConfig, sandbox: WorkerConfig): WorkerConfig {
  return environmentOf(env) === 'sandbox' ? sandbox : production;
}
