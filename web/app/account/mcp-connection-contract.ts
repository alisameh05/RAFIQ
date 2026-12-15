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
  tunnelEndpoint?: string | null;
  grants: McpGrant[];
  availableScopes: McpScope[];
};

export type McpGalleryClientId =
  | 'claude-desktop'
  | 'cursor'
  | 'vscode'
  | 'mcp-inspector'
  | 'remote-tunnel';

export type McpGalleryClient = {
  id: McpGalleryClientId;
  name: string;
  transport: string;
  configPath: string;
  summary: string;
  steps: string[];
};

export const MCP_GALLERY_CLIENTS: readonly McpGalleryClient[] = [
  {
    id: 'claude-desktop',
    name: 'Claude Desktop',
    transport: 'Streamable HTTP bridge (mcp-remote)',
    configPath: 'claude_desktop_config.json',
    summary: 'Connect Claude Desktop to your local RAFIQ /mcp server via mcp-remote and OAuth PKCE.',
    steps: [
      'Open Claude Desktop -> Settings -> Developer -> Edit Config.',
      'Paste this configuration into claude_desktop_config.json and restart Claude Desktop.',
      'When prompted, sign in to RAFIQ and approve driving:read and/or reports:author in D24.',
    ],
  },
  {
    id: 'cursor',
    name: 'Cursor',
    transport: 'Native Streamable HTTP',
    configPath: '.cursor/mcp.json',
    summary: 'Add RAFIQ as a native HTTP MCP server in Cursor.',
    steps: [
      'Open Cursor Settings -> MCP -> Add new global or workspace MCP server (.cursor/mcp.json).',
      'Paste the Streamable HTTP URL configuration below.',
      'Click Connect/Authorize in Cursor to complete D24 consent for your chosen scopes.',
    ],
  },
  {
    id: 'vscode',
    name: 'VS Code',
    transport: 'Native Streamable HTTP',
    configPath: '.vscode/mcp.json',
    summary: 'Register RAFIQ in VS Code Copilot / MCP settings.',
    steps: [
      'Create or open .vscode/mcp.json (or User MCP configuration via Command Palette: MCP: Open User Configuration).',
      'Paste the HTTP server entry below and save.',
      'Start the RAFIQ server from the MCP view and complete D24 OAuth authorization in your browser.',
    ],
  },
  {
    id: 'mcp-inspector',
    name: 'MCP Inspector',
    transport: 'Streamable HTTP + Reference Client CLI',
    configPath: 'Terminal / Inspector UI',
    summary: 'Inspect tools interactively with MCP Inspector or run the RAFIQ Reference Client CLI.',
    steps: [
      'Run npx @modelcontextprotocol/inspector in PowerShell.',
      'Select Transport Type: Streamable HTTP and enter the RAFIQ endpoint URL below.',
      'Or run the deterministic RAFIQ Reference Client script from the repository root.',
    ],
  },
  {
    id: 'remote-tunnel',
    name: 'Remote / Tunnel',
    transport: 'HTTPS Dev Tunnel (Cloudflare / ngrok)',
    configPath: 'Tunnel + Remote Client JSON',
    summary: 'Expose your local FastAPI /mcp endpoint over HTTPS for remote or cloud-hosted MCP clients.',
    steps: [
      'Start an HTTPS tunnel pointing at local FastAPI: cloudflared tunnel --url http://127.0.0.1:8000 (or ngrok http 127.0.0.1:8000).',
      'Optionally set RAFIQ_MCP_PUBLIC_ORIGIN=https://<tunnel-host> in .env.local and restart api so D23 pre-fills your tunnel.',
      'Paste your https://<tunnel-host> URL above (or in the client config below) and complete D24 OAuth consent.',
    ],
  },
];

export function normalizeTunnelEndpoint(raw: string): { endpoint: string | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { endpoint: null, error: null };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { endpoint: null, error: 'Enter a valid HTTPS tunnel URL (for example, https://example.trycloudflare.com).' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    return { endpoint: null, error: 'Tunnel URL must use https:// with no credentials or fragment.' };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  if (path && path !== '/mcp') {
    return { endpoint: null, error: 'Use the tunnel base origin or /mcp path (for example, https://example.trycloudflare.com/mcp).' };
  }
  return { endpoint: `${parsed.origin}/mcp`, error: null };
}

export function buildClientSnippet(
  clientId: McpGalleryClientId,
  localEndpoint: string,
  tunnelEndpoint: string | null,
): string {
  const effectiveEndpoint = tunnelEndpoint ?? localEndpoint;
  switch (clientId) {
    case 'claude-desktop':
      return JSON.stringify(
        {
          mcpServers: {
            rafiq: {
              command: 'npx',
              // mcp-remote sends Mcp-Method on every request. RAFIQ then requires the matching
              // 2026-07-28 request metadata, which mcp-remote only adds in this mode.
              args: ['-y', 'mcp-remote', effectiveEndpoint, '--protocol', 'auto'],
            },
          },
        },
        null,
        2,
      );
    case 'cursor':
      return JSON.stringify(
        {
          mcpServers: {
            rafiq: {
              url: effectiveEndpoint,
            },
          },
        },
        null,
        2,
      );
    case 'vscode':
      return JSON.stringify(
        {
          servers: {
            rafiq: {
              type: 'http',
              url: effectiveEndpoint,
            },
          },
        },
        null,
        2,
      );
    case 'mcp-inspector':
      return [
        '# 1) Interactive MCP Inspector (Streamable HTTP)',
        'npx -y @modelcontextprotocol/inspector',
        `#    Transport: Streamable HTTP | URL: ${effectiveEndpoint}`,
        '',
        '# 2) RAFIQ Reference Client CLI (deterministic OAuth S256 + reads/reports)',
        `python ops/validation/mcp_reference_client.py --endpoint ${localEndpoint} --exercise-reads`,
      ].join('\n');
    case 'remote-tunnel': {
      const remoteUrl = tunnelEndpoint ?? 'https://YOUR-TUNNEL-HOST.trycloudflare.com/mcp';
      return [
        '# Terminal 1: Start an HTTPS dev tunnel to local FastAPI (127.0.0.1:8000)',
        'cloudflared tunnel --url http://127.0.0.1:8000',
        '',
        '# Remote Streamable HTTP client config',
        JSON.stringify(
          {
            mcpServers: {
              rafiq: {
                url: remoteUrl,
              },
            },
          },
          null,
          2,
        ),
      ].join('\n');
    }
  }
}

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
  const tunnelEndpoint = typeof body.tunnelEndpoint === 'string' ? body.tunnelEndpoint : null;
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
  return { endpoint: body.endpoint, tunnelEndpoint, grants, availableScopes };
}
