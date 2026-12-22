export interface StepBridgeConfig {
  port: number;
  region: string;
  registryEnv: string;
  gatewaySecret: string;
  draining: boolean;
  dataDir?: string;
}

export function loadConfig(overrides: Partial<StepBridgeConfig> = {}): StepBridgeConfig {
  return {
    port: overrides.port ?? Number(process.env.STEPBRIDGE_PORT ?? 8080),
    region: overrides.region ?? process.env.STEPBRIDGE_REGION ?? 'us-east',
    registryEnv: overrides.registryEnv ?? process.env.REGISTRY_ENV ?? 'us-east',
    gatewaySecret: overrides.gatewaySecret ?? process.env.GATEWAY_SECRET ?? '',
    draining: overrides.draining ?? false,
    dataDir: overrides.dataDir,
  };
}
