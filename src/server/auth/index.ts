import 'server-only';
import { AppAuth } from './app';
import { authMode } from './mode';

export { authMode } from './mode';
import type { AuthGateway } from './types';

let gateway: AuthGateway | null = null;
export function auth(): AuthGateway {
  gateway ??= new AppAuth(authMode());
  return gateway;
}
export type { Session } from './types';
