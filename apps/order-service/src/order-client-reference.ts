type StoredOrderReference = {
  client_order_id?: unknown;
  meta_data?: unknown;
  request_payload?: unknown;
  orderout_order_payload?: unknown;
  fnb_order?: unknown;
};

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { return record(JSON.parse(value)); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function metaClientId(value: unknown): unknown {
  return Array.isArray(value)
    ? value.find((entry) => record(entry)?.key === '_pos_client_order_id')?.value
    : null;
}

/** Matches the client ID exposed by total-orders, including older metadata-only orders. */
export function storedClientOrderReference(row: StoredOrderReference): string | null {
  const request = record(row.request_payload);
  const source = record(record(row.orderout_order_payload)?.source);
  for (const candidate of [
    row.client_order_id,
    metaClientId(row.meta_data),
    metaClientId(request?.meta_data),
    record(row.fnb_order)?.client_order_id,
    source?.externalReferenceId,
  ]) {
    const value = String(candidate ?? '').trim();
    if (value) return value;
  }
  return null;
}
