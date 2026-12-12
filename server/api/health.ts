import { healthPayload } from '../../src/lib/health'

export function onRequestGet(): Response {
  return new Response(JSON.stringify(healthPayload()), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}
