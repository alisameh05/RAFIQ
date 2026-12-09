export type McpScope = 'driving:read' | 'reports:author';

export type McpGrant = {
  grantId: string;
  clientId: string;
  clientName: string;
  scope: McpScope;
  grantedAt: string;
};

export type McpConnection = {
  endpoint: string;
  grants: McpGrant[];
  availableScopes: McpScope[];
};

export function parseMcpConnection(value: unknown): McpConnection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid MCP connection');
  }
  const body = value as Record<string, unknown>;
  if (
    typeof body.endpoint !== 'string'
    || !Array.isArray(body.grants)
    || !Array.isArray(body.availableScopes)
  ) {
    throw new Error('Invalid MCP connection');
  }
  const grants = body.grants.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid MCP grant');
    const grant = entry as Record<string, unknown>;
    if (
      typeof grant.grantId !== 'string'
      || typeof grant.clientId !== 'string'
      || typeof grant.clientName !== 'string'
      || (grant.scope !== 'driving:read' && grant.scope !== 'reports:author')
      || typeof grant.grantedAt !== 'string'
    ) {
      throw new Error('Invalid MCP grant');
    }
    return {
      grantId: grant.grantId,
      clientId: grant.clientId,
      clientName: grant.clientName,
      scope: grant.scope as McpScope,
      grantedAt: grant.grantedAt,
    };
  });
  const availableScopes = body.availableScopes.filter(
    (scope): scope is McpScope => scope === 'driving:read' || scope === 'reports:author',
  );
  return { endpoint: body.endpoint, grants, availableScopes };
}
