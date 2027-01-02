// The database API answers 1,000 rows at most per read, whatever the limit asked for. Read page by page instead.
export async function pageAll(make, size = 1000, maxPages = 80) {
  const out = [], seen = new Set();
  for (let i = 0; i < maxPages; i++) {
    const { data, error } = await make().range(i * size, i * size + size - 1);
    if (error) throw new Error(error.message || 'read failed');
    const fresh = (data || []).filter((r) => !seen.has(r.id) && seen.add(r.id));
    out.push(...fresh);
    if (!data || data.length < size || !fresh.length) break;
  }
  return out;
}
/** Every client of one salon. Throws when it can't be read. */
export const allClients = (c, tenantId, cols = '*') => pageAll(() => c.from('clients').select(cols).eq('tenant_id', tenantId).order('id', { ascending: true }));
