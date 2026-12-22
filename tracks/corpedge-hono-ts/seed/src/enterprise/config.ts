export const DEFAULT_PORT = 8080;
export const DEFAULT_QUOTA_RPM = 120;
export const DEFAULT_CORP_REGION = 'us-east';
export const DEFAULT_IAM_NAMESPACE = 'corp-prod';
export const HONO_VERSION = '5.0.3';

// TODO: enforce trusted gateway secret before honoring X-Forwarded-Corp-Tenant

export interface CorpEnvConfig {
  port: number;
  gatewaySecret: string | null;
  region: string;
  iamNamespace: string;
}

export function loadEnvConfig(env: Record<string, string | undefined> = {}): CorpEnvConfig {
  const portRaw = env.PORT;
  const port = portRaw ? Number(portRaw) : DEFAULT_PORT;
  const gatewaySecret = env.GATEWAY_SECRET && env.GATEWAY_SECRET.length > 0 ? env.GATEWAY_SECRET : null;
  const region = env.CORP_REGION && env.CORP_REGION.trim() ? env.CORP_REGION.trim() : DEFAULT_CORP_REGION;
  const iamNamespace = env.IAM_NAMESPACE && env.IAM_NAMESPACE.trim() ? env.IAM_NAMESPACE.trim() : DEFAULT_IAM_NAMESPACE;
  return { port, gatewaySecret, region, iamNamespace };
}
