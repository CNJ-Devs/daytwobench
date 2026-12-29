export interface FlagMeshConfig {
  port: number;
  region: string;
  edgeEnv: string;
  gatewaySecret: string;
  draining: boolean;
  dataDir?: string;
}

export function loadConfig(overrides: Partial<FlagMeshConfig> = {}): FlagMeshConfig {
  return {
    port: overrides.port ?? Number(process.env.FLAGMESH_PORT ?? 8080),
    region: overrides.region ?? process.env.FLAGMESH_REGION ?? 'us-east',
    edgeEnv: overrides.edgeEnv ?? process.env.EDGE_ENV ?? 'us-east',
    gatewaySecret: overrides.gatewaySecret ?? process.env.GATEWAY_SECRET ?? '',
    draining: overrides.draining ?? false,
    dataDir: overrides.dataDir,
  };
}
