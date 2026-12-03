// Looks up product names for the retailer IDs in a WhatsApp order.
// Best-effort: any failure returns an empty map so the caller falls back to IDs.
const GRAPH_VERSION = 'v21.0' // match the version used in meta-api.ts

export async function lookupProductNames(
  catalogId: string,
  retailerIds: string[],
  accessToken: string
): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  if (!catalogId || retailerIds.length === 0) return names

  await Promise.all(
    retailerIds.map(async (rid) => {
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), 4000)
        const params = new URLSearchParams({
          fields: 'name,retailer_id',
          filter: JSON.stringify({ retailer_id: { eq: rid } }),
          access_token: accessToken,
        })
        const res = await fetch(
          `https://graph.facebook.com/${GRAPH_VERSION}/${catalogId}/products?${params}`,
          { signal: ctrl.signal }
        )
        clearTimeout(timer)
        const json = await res.json()
        if (!res.ok) {
          console.warn('[catalog] lookup failed:', json?.error?.message ?? res.status)
          return
        }
        const name = json?.data?.[0]?.name
        if (name) names[rid] = name
      } catch (e) {
        console.warn('[catalog] lookup error:', e instanceof Error ? e.message : e)
      }
    })
  )
  return names
}