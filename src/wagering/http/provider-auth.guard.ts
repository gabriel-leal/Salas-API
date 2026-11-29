import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';

/** Deliberate no-op extension point: challenge authentication is out of scope. */
@Injectable()
export class ProviderAuthGuard implements CanActivate {
  canActivate(_context: ExecutionContext): boolean {
    return true;
  }
}
