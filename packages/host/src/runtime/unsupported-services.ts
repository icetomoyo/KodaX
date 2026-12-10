import type { RuntimeCredentialService, RuntimeHostToolService } from '../client-host-authorization.js';

export function createUnsupportedCredentialService(): RuntimeCredentialService {
  return {
    async registerScoped() {
      throw new Error("Credential broker registration requires a shared daemon client.");
    },
    async resumeScoped() {
      throw new Error("Credential broker resume requires a shared daemon client.");
    },
    async register() {
      throw new Error(
        "Credential broker registration requires a shared daemon client.",
      );
    },
    async resume() {
      throw new Error(
        "Credential broker resume requires a shared daemon client.",
      );
    },
    async revoke() {
      return false;
    },
  };
}

export function createUnsupportedHostToolService(): RuntimeHostToolService {
  return {
    async register() {
      throw new Error(
        "Host tool registration requires a shared daemon client.",
      );
    },
    async resume() {
      throw new Error("Host tool resume requires a shared daemon client.");
    },
    async getInvocation() {
      return undefined;
    },
    async revoke() {
      return false;
    },
  };
}
