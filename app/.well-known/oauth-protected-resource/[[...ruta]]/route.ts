import { NextResponse, type NextRequest } from 'next/server'
import { AUTH_SERVER } from '@/lib/mcp/auth'

// Le dice a ChatGPT dónde se inicia sesión para usar /api/mcp (RFC 9728).
export function GET(request: NextRequest) {
  return NextResponse.json({
    resource: `${request.nextUrl.origin}/api/mcp`,
    resource_name: 'Tres Bandas',
    authorization_servers: [AUTH_SERVER],
    scopes_supported: ['email'],
    bearer_methods_supported: ['header'],
  })
}
