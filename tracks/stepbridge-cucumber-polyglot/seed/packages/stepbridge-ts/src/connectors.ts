import type { StepExpressionRecord } from './types.ts';

export interface ConnectorExport {
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

// TODO: drop legacy XML stylesheet export once archive migrates.
export const ACTIVE_CONNECTORS = ['Connector-Jira', 'Connector-LegacyXml'] as const;

export function exportConnector(
  connectorName: string,
  tenantId: string,
  expressions: StepExpressionRecord[],
): ConnectorExport | null {
  if (connectorName === 'Connector-Jira') {
    return {
      headers: { 'X-Jira-Schema': 'cucumber-v1' },
      body: {
        connector: 'Connector-Jira',
        tenantId,
        steps: expressions.map((e) => ({ id: e.id, expression: e.expression, version: e.version })),
      },
    };
  }
  if (connectorName === 'Connector-LegacyXml') {
    return {
      headers: { 'X-LegacyXml-Mode': 'compat-v0' },
      body: {
        connector: 'Connector-LegacyXml',
        tenantId,
        nodes: expressions.map((e) => ({ key: e.id, pattern: e.expression })),
      },
    };
  }
  return null;
}
